# CLI / UI Parity Audit

Rule (constitutional, see CLAUDE.md): anything a person can do by pointing and
clicking in Maestro, an agent MUST be able to do through `maestro-cli`, through
the same code path. A UI action ships with its CLI verb. This file records where
that holds today, where it does not yet, and why.

Audited 2026-08-19 against the three surfaces that define "clickable": the
keyboard shortcut registry (`src/renderer/constants/shortcuts.ts`), the Quick
Actions command builders (`src/renderer/components/QuickActionsModal/commands/`),
and the Left Bar context menus (`src/renderer/components/SessionList/`). The
authoritative CLI surface is `docs/cli-reference.md`, generated from the
Commander tree by `npm run gen:cli-reference`.

## Focus belongs to the human (`--background` / `--focus`)

An agent may create a surface. It may not decide the human should be looking at
it. Every verb that can move the Maestro view or raise a notice carries a
`background` bit so a caller that wants to stay out of the way has a way to say
so, and the bundled system prompt tells agents to pass it by DEFAULT.

`background: true` means exactly two things, everywhere: the active **agent**
does not change, and the active **tab** inside any agent does not change. The
surface is still created and still addressable - it lands in the tab bar the way
a browser opens a background tab. "Created but invisible" is a different bug and
must never pass as background placement.

### The flag is ADDITIVE. One verb's default changed.

The defect was that an agent which wanted to be polite had no way to ask. It was
**not** that the verbs focus. Every verb behaves exactly as it did before when
the flag is absent, so no existing script, playbook, Cue prompt, or
muscle-memory invocation changes - what changed is the guidance, which now says
to pass the flag rather than leaving each agent to guess.

That split matters: flipping the CLI defaults would silently rewrite behaviour
for every caller that has already shipped, including the web and mobile clients,
which send the same messages and legitimately DO want to focus. Flipping the
guidance changes only what new calls ask for.

The one exception is `refresh-auto-run`, whose CLI default is now background.
Its focusing default only switched agents when the target was NOT on screen, so
it fired exactly when the user was looking elsewhere: every Cue script or agent
turn that ended with an unflagged refresh yanked the user to that agent. The
flip is CLI-side (`CLI_BACKGROUND_DEFAULTS`), so a web client that omits the
field still gets the old behaviour, and `--focus` restores it from the CLI.

| Verb                                              | Message                                               | Default (unchanged)                     |
| ------------------------------------------------- | ----------------------------------------------------- | --------------------------------------- |
| `open-file`                                       | `open_file_tab`                                       | focuses                                 |
| `open-terminal`                                   | `open_terminal_tab`                                   | focuses                                 |
| `open-browser`                                    | `open_browser_tab`                                    | focuses                                 |
| `browser-pick`                                    | `pick_browser_element`                                | focuses (switches to the AI tab)        |
| `tab new`                                         | `new_tab` / `new_ai_tab_with_prompt`                  | focuses                                 |
| `dispatch --new-tab`                              | `new_ai_tab_with_prompt`                              | **background** (as it always was)       |
| `dispatch` (no `--new-tab`)                       | `send_command`                                        | selects the target agent                |
| `create-agent`                                    | `create_session`                                      | selects the new agent                   |
| `create-worktree`                                 | `create_worktree_session` + `send_command`            | selects the new agent                   |
| `switch-mode`                                     | `switch_mode`                                         | switches                                |
| `refresh-auto-run`                                | `refresh_auto_run_docs`                               | **background** (flipped; `--focus`)     |
| `refresh-files`                                   | `refresh_file_tree`                                   | **already quiet**; flag accepted, no-op |
| `focus-agent`, `send --tab`, `open`, `open-graph` | `select_session`, `open_modal`, `open_document_graph` | **always foreground, no flag**          |

`focus-agent`, `send --tab`, `open` and `open-graph` exist TO move the view - the
caller named that intent, and the graph is a full-window overlay whose only
effect IS being looked at, so a background one would do nothing. They are
deliberately absent from the table and must stay that way.

`--focus` ships on every verb even where it currently just names the default,
because a future default flip needs the escape hatch to already exist.

`browser-pick --queue` is quiet by itself: it sends the pick as its own queued
message and never touches the view, so `--background` and `--focus` have nothing
left to decide there.

### Two verbs of one command name: `dispatch`

`dispatch --new-tab` is background by default and `dispatch` (writing to an
existing tab) is not. Both are correct - one creates a surface the caller will
address by id, the other writes into a conversation - and they are why the table
is keyed by **verb** rather than by message. `send_command` is also what
`create-worktree` uses to deliver its optional `--message`, and that call carries
the placement the CALLER resolved for `create-worktree` rather than re-resolving
as `dispatch`. Without that, `create-worktree --background --message "..."`
created the agent quietly and was then yanked onto it one message later, which
reads as the flag not working.

### `ask` is not `dispatch --background`

`--background` decides where the VIEW lands. It does not decide which
conversation the prompt joins. A backgrounded `dispatch` still writes into the
target's active tab, so a question sent that way lands in the middle of whatever
the user has open with that agent - quietly, which is worse, because they find it
later with no idea where it came from.

`maestro-cli ask` is the verb for a question. It routes to the cross-agent
consult path (`cross_agent_ask` -> `consultAgent` -> `runCrossAgentAsk` ->
`sendCrossAgentRequest`), the same one a typed `@mention` takes: a hidden tab on
the target, a fresh context, no focus, no unread, and the answer returned to the
caller. It carries no `--background` flag because there is no foreground form of
it - a consult that took over the screen would not be a consult.

The rule for a new agent-to-agent verb: if the caller wants an ANSWER, it rides
the consult path; if it wants the other agent to DO something, it rides dispatch
and the placement flags apply.

### Verbs that accept the flag and ignore it

`refresh-files` and `files-root` render no notice and move no selection: the
Files panel they touch is only drawn for the agent already on screen. It still accepts
`--background`, and `ALREADY_QUIET_VERBS` in `shared/focusPlacement.ts` is where
that is recorded.

This is not a placeholder. The guidance agents are given is "pass `--background`
unless the user asked to be taken there", and commander **rejects an unknown
option** - so one verb that refused the flag would turn a polite habit into a
failed command, and the rule would have to be taught as a lookup table instead of
a sentence. A verb belongs on that list only while it is genuinely quiet; the
moment one grows a notice or a selection change it moves into
`CLI_BACKGROUND_DEFAULTS` and the flag starts meaning something, with no change
to anything already calling it.

### Placement is not error suppression

A failed command still raises its toast with `background: true` set. The flag
says where a surface goes, not whether the user gets to hear that something
broke - `openTerminalTab`'s "Failed to start terminal" and `configureAutoRun`'s
"Worktree Error" toasts are deliberately ungated.

### The contract lives in one module

`src/shared/focusPlacement.ts`, imported by both ends:

- CLI: `resolveBackgroundFlag(flags, verb)` turns `--background` / `--focus`
  into the bit that goes on the wire. Keyed by **verb, not message**: `tab new
--prompt` and `dispatch --new-tab` both send `new_ai_tab_with_prompt` and
  disagree about the default, so keying by message would force one of them to
  change behaviour.
- Main process: `readBackgroundField(message)` reads it back, and it is an
  **opt-in** - only a literal `true` counts.

> [!WARNING]
> Never write `message.background !== false` in a handler. That reads an absent
> field as an opt-in and silently stops the verb from focusing, which breaks
> every existing caller at once. It is the single most likely way this change
> regresses, and it is why the read goes through one shared function.

### `--no-switch` is NOT a spelling of `--background`

They coexist on `open-file` and mean different things:

- `--no-switch` stays on the current agent and **still activates the tab there**.
  If you were already on that agent, your view still changes.
- `--background` changes nothing currently rendered, on any agent.

Passing both is fine; `--background` is strictly stronger and wins. Folding the
first into the second would silently change behaviour for everyone already
passing it. Worth knowing regardless: `--no-switch` reads like it means
`--background` and does not, so anyone who reached for it probably wanted the
stronger one.

### Renderer side

Background placement is the absence of a focus patch: the four `*FocusFields`
helpers in `src/renderer/utils/tabHelpers/focusFields.ts` are what make a tab visible, so
`createTab({ activate: false })`, `addTerminalTab(s, tab, { activate: false })`
and `handleOpenFileTab(file, { activate: false })` simply do not spread one.
`open_file_tab` is the one three-state path, because it has to serve both flags:

```
neither       -> switch agent, activate tab   (default)
--no-switch   -> stay on agent, activate tab
--background  -> touch nothing rendered anywhere
```

### Verifying

Use `Claude/Tools/focus_watch.py`, never your eyes: it logs every focus
transition, so an inert flag cannot pass as a fix. **Two runs per verb:**

1. **With `--background`**, against a _different_ agent than the focused one:
   the log stays empty, and the surface still exists (`tab show`,
   `session list`, `list terminals`).
2. **Without the flag**: the log records exactly the jump it recorded before.
   Since no default changed (except `refresh-auto-run`), an unflagged call
   that stops focusing is a regression - and it is the failure mode this design is most likely to
   produce.

## How to add a scriptable write

Persistent per-agent and per-tab state goes through **one** message:
`update_session_config`. It is the only write path that has all three of the
things a scriptable operation needs:

1. An **allowlist** in the renderer, so the CLI cannot write arbitrary `Session`
   internals.
2. A **response channel**, so the CLI learns whether the write landed instead of
   assuming it did.
3. A **`setMany` flush** before the ack, so a read taken immediately after the
   write sees the new value rather than racing the renderer's 2 second debounced
   persistence.

The handler lives in `useAppRemoteEventListeners.ts`
(`maestro:remoteUpdateSessionConfig`). It holds two allowlists: agent fields,
and - when the patch carries a `tabId` - AI tab fields. Adding a scriptable
field usually means one allowlist entry plus one CLI verb.

Do **not** reach for the older `mainWindow.webContents.send('remote:...')`
pattern (`star_tab`, `toggle_bookmark`, `reorder_tab`) for new state. Those are
fire-and-forget: they report success as soon as the message is handed to the
renderer, they do not confirm the renderer applied anything, and they do not
flush. They stay because the mobile web client speaks them.

Prefer **explicit set operations over toggles**. A toggle is unusable from a
script: re-running it flips back, and an agent driving the desktop has no
reliable way to observe the result mid-flight. `bookmark`/`unbookmark`,
`tab star`/`tab unstar`, and `tab read`/`tab unread` are all set verbs for this
reason.

Every write should have a matching read. A verb an agent cannot verify is a verb
an agent has to guess about.

A tab-targeted verb takes its tab id through `resolveTabEntry()`
(`src/cli/services/session-command.ts`), which accepts an exact id, a unique
prefix, or the literal `active` - the tab that agent has selected, with
`-a <agent-id>` naming whose. Use the helper rather than matching ids yourself:
it returns the whole `DesktopTabEntry`, so a verb that needs the current value
(`tab thinking cycle`) reads it from the same call that resolved the tab instead
of taking a second round trip or trusting a value the caller guessed.

## Covered

Notification center history uses the live desktop `notificationStore` over a request-response bridge. Main owns durable append/read/clear mutations in `maestro-notification-history.json`; renderer snapshots are synchronized across windows, and CLI results await committed writes. `notify inbox list --unread` filters the snapshot, `read <id>` / `read-all` update read state, `clear` clears history, `dismiss [id]` dismisses one entry or clears visible toasts, and `activate <id>` / `link <id>` run the same entry and inline-link actions as the UI. Every result includes the resulting unread count and history. `detail <id>` / `collapse` expand and collapse the same in-inbox details view. The five opt-in inbox preferences are registered settings and can be changed with `settings set <key> <value>`. `open notification-center` and `notify inbox open` open the app-level popover even when the Main Panel header is absent.

| Point-and-click action                                                                                                    | CLI                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| See how long Maestro has been up (About modal, palette **Show Maestro Uptime**)                                           | `version` (`--json`: `startedAt`, `uptimeSeconds`), `status`                                                                |
| Open / close notification center                                                                                          | `open notification-center`, `notify inbox open` / `close`                                                                   |
| Read / clear / activate notification history                                                                              | `notify inbox list`, `read`, `read-all`, `clear`, `activate`, `link`                                                        |
| Dismiss one / all visible notifications                                                                                   | `notify inbox dismiss [id]`                                                                                                 |
| Expand / collapse full inbox details                                                                                      | `notify inbox detail <id>` / `collapse`                                                                                     |
| In-App Toasts switch (bell popover, palette, Toggle In-App Toasts)                                                        | `settings set toastDuration -1` (off) / `settings set toastDuration <seconds>` (on)                                         |
| Bookmark / unbookmark an agent (Cmd+Shift+B)                                                                              | `bookmark` / `unbookmark`, or `update-agent --bookmark`                                                                     |
| Create / rename / remove an agent                                                                                         | `create-agent`, `rename-agent`, `remove-agent`                                                                              |
| Edit Agent modal fields                                                                                                   | `update-agent`, `settings agent set`                                                                                        |
| Switch an agent's provider                                                                                                | `update-agent --provider --force`                                                                                           |
| Move an agent to a group                                                                                                  | `update-agent --group`                                                                                                      |
| Change working directory                                                                                                  | `update-agent --cwd`                                                                                                        |
| SSH remote execution config                                                                                               | `update-agent --ssh-remote / --ssh-cwd`, `create-ssh-remote`                                                                |
| Edit an SSH remote, incl. its `ssh -o` list                                                                               | `update-ssh-remote --ssh-option / --clear-ssh-options`                                                                      |
| SSH outage dialog: which remotes are down, "Check Now"                                                                    | `ssh-remote-status`, `ssh-remote-status --check <remote-id>` (Dismiss is per-window view state)                             |
| Focus an agent, switch AI/Shell mode                                                                                      | `focus-agent [--tab <id\|name>]`, `switch-mode`                                                                             |
| Create / rename / remove a group                                                                                          | `create-group`, `rename-group`, `remove-group`                                                                              |
| Group icon, color, and nesting                                                                                            | `create-group --icon/--color/--parent`, `update-group`                                                                      |
| Move an agent or a whole group to another window                                                                          | `window move-agent`, `window move-group` (`--to new\|main\|<n>`); read: `window list`                                       |
| Create a worktree agent                                                                                                   | `create-worktree`                                                                                                           |
| New / close / rename a tab                                                                                                | `tab new`, `tab close`, `tab rename`                                                                                        |
| Reopen the last closed tab (Cmd+Shift+T, palette)                                                                         | `tab reopen -a <agent>` (`--background` keeps the visible tab); read: `session list`                                        |
| Star a tab (Cmd+Shift+S)                                                                                                  | `tab star` / `tab unstar`                                                                                                   |
| Mark a tab unread                                                                                                         | `tab unread` / `tab read`                                                                                                   |
| Toggle Save to History                                                                                                    | `tab save-to-history`                                                                                                       |
| Composer chips: thinking, read-only access                                                                                | `tab thinking` (off/on/sticky/cycle), `tab read-only`                                                                       |
| Model / effort pills on one tab                                                                                           | `tab model`, `tab effort` (`inherit` clears the override)                                                                   |
| Refresh the model list (pill dropdown, Model & Effort console, Settings)                                                  | `list models <provider> --refresh`; read: `list models <provider>`                                                          |
| Codex Cyber Access Program (Daybreak), New / Edit Agent                                                                   | `create-agent`, `update-agent --cyber-access-program`; read: `show agent`                                                   |
| Daybreak switch in the model menu and the Model & Effort console (one tab)                                                | `tab cyber-access` (`inherit` clears the override); read: `tab show`, `session list --json`                                 |
| Daybreak badge on each model in a Codex picker                                                                            | read: `show agent` ("Daybreak models", "No Daybreak"; `codexModels` in `--json`)                                            |
| Picking a model that turns Daybreak off                                                                                   | `tab model` plus `tab cyber-access <tab-id> off`; `tab model` alone only warns                                              |
| Enter-to-send chip                                                                                                        | `tab enter-to-send`                                                                                                         |
| Read one tab's settings back                                                                                              | `tab show`, or `session list --json`                                                                                        |
| Move Tab to First / Last                                                                                                  | `tab move <tab-id> first\|last\|<index>`                                                                                    |
| Send a message                                                                                                            | `send`, `dispatch`                                                                                                          |
| Command mode (`!`) in an AI chat, and a code fence's Run button                                                           | `dispatch --shell [--tab <tab-id>] "<command>"`; read: `shell read <agent> [run-id] [--wait]`                               |
| A chat shell command card's Stop button                                                                                   | `shell stop <agent> [run-id]`; read: `shell read`                                                                           |
| Run a command in a terminal tab                                                                                           | `send-terminal`; read: `read-terminal`                                                                                      |
| Consult another agent (`@mention`)                                                                                        | `ask <agent> "<question>" --from <caller>`                                                                                  |
| Side question about a tab (`/btw <question>`)                                                                             | `ask <agent> "<question>" --btw [--tab <tab-id>]`                                                                           |
| Open a file / URL / terminal tab                                                                                          | `open-file`, `open-browser`, `open-terminal`                                                                                |
| Click a folder link (reveal it in the Files panel)                                                                        | `open-file <folder>` (both ride `revealPathInFileTree`)                                                                     |
| Click a link to a heading in a note (`[[Note#Heading]]`, `Note.md#heading`)                                               | `open-file <file> --heading <text>` (both set `pendingScrollToHeading`)                                                     |
| Files panel `⋯` switcher: browse an Additional Directory, or Main                                                         | `files-root <dir>`, `files-root --main`; read: `files-root [--json]`                                                        |
| Open a modal or dashboard                                                                                                 | `open <surface> [--tab]` (registry in `src/shared/uiSurfaces.ts`)                                                           |
| Auto Run: start, stop, resume, skip, abort                                                                                | `auto-run`, `stop-auto-run`, `resume-auto-run`, ...                                                                         |
| Settings, theme, Encore features                                                                                          | `settings`, `theme`, `set-theme`, `encore`                                                                                  |
| File editor Vim keybindings (Settings -> Display -> File Edit & Preview)                                                  | `settings set fileEditVimMode true`                                                                                         |
| Heading styles, H1-H6 font and size, Restore Default Headings (Settings -> Display -> Headings)                           | `display heading <h1-h6> --font <family> --size <px>`, `--reset`; read: `display heading`                                   |
| Toasts and center flashes                                                                                                 | `notify toast`, `notify flash`                                                                                              |
| Save a pasted chat image (right-click)                                                                                    | `image save` (`image list` to find it)                                                                                      |
| Cue subscriptions and scheduled tasks                                                                                     | `cue trigger`, `cue schedule`, `cue pipeline`                                                                               |
| Cue Model / Effort (graph node, Scheduled Tasks)                                                                          | `cue model`, `cue schedule --tier --model --effort`; read: `cue model`, `cue list`                                          |
| Draft Messages review (Cmd+K -> Review All Draft Messages): list, edit, send, delete drafts                               | `drafts list`, `drafts edit`, `drafts send <tab-ids...>\|--all`, `drafts delete <tab-ids...>\|--all`; `open draft-messages` |
| Snooze a tab, list / wake / dismiss what is parked                                                                        | `snooze tab`, `snooze list`, `unsnooze`, `snooze dismiss`, `snooze reschedule`, `snooze history`                            |
| Switch Account modal (list provider accounts, switch the agent to one)                                                    | `account list --agent`, `account switch --agent --to`                                                                       |
| Send Feedback modal (open / file / +1)                                                                                    | `open feedback`, `feedback auth\|search\|submit\|subscribe`                                                                 |
| Feedback: screenshots, support package box                                                                                | `feedback submit --attach <png...> --support-package`                                                                       |
| Feedback: Running as (account picker)                                                                                     | `feedback accounts [--use <key> \| --clear]`                                                                                |
| Feedback: Log in to GitHub / Check Again                                                                                  | `feedback login`, `feedback auth --fresh`                                                                                   |
| Agent error: Install <provider> (CLI missing)                                                                             | `install-command <provider> [--platform] [--json]` (prints the line)                                                        |
| Check for Updates or Rollback: Roll Back (list earlier releases, download one)                                            | `rollback [version] [--prerelease] [--json]`; open the window with `open updates`                                           |
| Feedback: live self-diagnosis                                                                                             | `feedback diagnose`                                                                                                         |
| Feedback: Submit now (early exit)                                                                                         | `feedback submit` (the caller supplies whatever fields it has)                                                              |
| Create Debug Package (support package)                                                                                    | `support-package -o <dir> [--no-logs ...]`                                                                                  |
| Codex visualization frame: Open in browser                                                                                | `open-visualization <path> [--agent] [-o <file>] [--no-open] [--json]` (read: the written path)                             |
| Start / End Performance Profiling                                                                                         | `profiling start [--max 30s\|1m\|2m\|5m\|full] [--send-to <agent>]`, `profiling status`, `profiling stop -o <zip>`          |
| LIVE panel: web interface on/off, Cloudflare tunnel on/off, URLs                                                          | `live on [--tunnel]`, `live off`, `live tunnel on\|off`; read: `live status`                                                |
| LIVE panel: Remote Control "Use your own domain" (named Cloudflare tunnel)                                                | `live tunnel-config --hostname <h> --token-file <f>\|--name <n>`, `--clear`; read: `live tunnel-config`                     |
| LIVE panel: Stable Link toggle and "New link" (fixed address through runmaestro.ai)                                       | `live stable-link on\|off\|rotate`; read: `live stable-link`                                                                |
| Cue dashboard: subscription on/off switch                                                                                 | `cue enable <sub>`, `cue disable <sub>` (any event type)                                                                    |
| Cue Pipeline List: Suspend / Resume (row), Suspend all / Resume all (By agent, By group sections)                         | `cue suspend\|resume [pipeline...] [--agent] [--group] [--dry-run]`; read: `cue pipelines [--agent] [--group]`              |
| Cue Pipeline List: Creation sort                                                                                          | `cue pipelines --sort creation [--json]` (`first_seen_at` per pipeline)                                                     |
| Cue dashboard: activity log                                                                                               | `cue activity [-a <agent>] [-n <limit>]`                                                                                    |
| Cue dashboard: engine status and lease-blocked notice                                                                     | `cue status [--json]` (also shown in `cue list` text output)                                                                |
| Cue dashboard: stat strip, When it runs (and an hour's runs), Needs attention                                             | `cue fleet [--hour <HH\|ISO>] [--heartbeats] [--json]`                                                                      |
| Cue Pipeline List, By agent header: Run Now (whole agent), queue depth, ownership warning                                 | `cue trigger <sub>`, one per trigger group; read: `cue fleet --json` (attention), `cue status`                              |
| Auto Run panel: progress                                                                                                  | `auto-run-status -a <agent>`                                                                                                |
| Auto Run: queue a run behind the current one (CLI-first; the panel does not draw the queue yet)                           | `auto-run <docs...> --queue`, read back and manage with `auto-run-queue [-a <agent>] [--remove <id>] [--clear] [--resume]`  |
| Auto Run: save as a playbook (documents must sit in the Auto Run folder)                                                  | `auto-run --save-as <name> <docs...>` (read back with `playbook <id> --dry-run`)                                            |
| Auto Run panel: Change folder                                                                                             | `auto-run-folder <path> -a <agent>`                                                                                         |
| Goal-Driven Auto Run: Verify Command field                                                                                | `goal-run <agent> <goal> --verify <command>`                                                                                |
| Goal-Driven Auto Run: Test the verify command                                                                             | `goal-verify <agent> <command>`                                                                                             |
| Thought Stream: Steer Auto Run (send a note, cancel one, read replies)                                                    | `steer-auto-run send <note> -a <agent>`, `steer-auto-run list`, `steer-auto-run cancel <id>`                                |
| Git Diff review comments (add, edit, remove, discard, send, compose)                                                      | `diff-review add <path> <lines> <text>`, `edit`, `list`, `remove`, `clear`, `send --compose`                                |
| File Preview review comments: Comment on Line(s), edit, remove, discard, send, compose                                    | `file-review add <file> <lines> <text>`, `edit`, `list`, `remove`, `clear`, `send --compose`                                |
| Playbook Exchange: browse, README, install                                                                                | `marketplace list`, `marketplace show <id>`, `marketplace import`                                                           |
| Prompt Links window and tile: create, list, revoke a `maestro://run` link (open the window: `open prompt-links`)          | `prompt-link create <agent> [prompt]`, `prompt-link list [--all]`, `prompt-link revoke <id>`                                |
| Usage Dashboard: Tokens tab, Overview token speed (avg / peak), Throughput Level                                          | `stats-tokens [-r <range>] [--refresh] [--json]`                                                                            |
| Usage Dashboard: Activity tab Prompts section (prompt cadence)                                                            | `stats [-r <range>] [--json]` (JSON under `prompts`)                                                                        |
| Usage-data scan progress (modal / corner card)                                                                            | `stats-indexing [--wait] [--timeout <s>] [--json]` (Hide / background are view-only)                                        |
| Usage Dashboard: Overview summary (queries, active agents, streak)                                                        | `stats [-r <range>] [--json]`                                                                                               |
| Usage Dashboard: raw stats database (any table)                                                                           | `stats-query <sql> [-p <value>...] [--json]` (read-only)                                                                    |
| Usage Dashboard: delegation score and Activity delegation trend                                                           | `stats-delegation [-r <range>] [--json]`                                                                                    |
| Usage Dashboard: Cue tab (totals, percentiles, breakdowns, trigger chips)                                                 | `stats-cue [-r <range>] [--exclude-trigger <type>...] [--json]`                                                             |
| Usage Dashboard: Anthropic Usage / OpenAI Usage tabs (cached plan usage)                                                  | `stats-plan-usage [--provider claude\|codex] [--json]`                                                                      |
| Usage Dashboard: Agent Overview Agents Over Time                                                                          | `stats-agents [-r <range>] [--json]`                                                                                        |
| Usage Dashboard: Auto Run (tab's run/task rules), agent turns by hour, wizard, resilience, daily and per-shortcut presses | `stats-activity [-r <range>] [--json]`                                                                                      |
| Usage Dashboard: Export button (JSON, or a zip of CSVs)                                                                   | `stats-export -o <path> [-f csv\|json] [-r <range>] [--json]`                                                               |
| Left Bar: Archive / Unarchive a group chat                                                                                | `group-chat archive <chat>` / `--restore` (read back with `group-chat list --all`)                                          |
| Left Bar / Cmd+Shift+U: Mark a group chat unread / read                                                                   | `group-chat unread <chat>` / `group-chat read <chat>` (read back with `group-chat list`)                                    |
| New Group Chat: moderator SSH Remote Execution                                                                            | `group-chat start <name> --moderator-ssh-remote <id>`                                                                       |
| Group chat: add an agent by @mention in a message                                                                         | `group-chat add <chat> <agent>` (ID, ID prefix or name; read back with `group-chat status`)                                 |
| Browser Design Mode: add a picked element to the message (pick card)                                                      | `browser-pick <tab> -s <css> [--note]`; read: `browser-picks`, its `--json` text and `pickId`                               |
| Browser Design Mode: queue a pick as its own message (pick card's Queue button, Alt+Enter)                                | `browser-pick <tab> -s <css> --queue`; id in `--json`; read: `queue list`; undo: `queue remove`                             |
| Browser Design Mode region pick: drag a box over the page, add the region to the message (region card)                    | `browser-pick <tab> --rect <x,y,w,h> [--note] [--queue]`; read: `browser-picks` or `queue list`                             |
| Browser Design Mode: list the chips waiting in the composer (chip strip, chip popover)                                    | `browser-picks [-a <agent>] [--json]` (id, kind, label, url, note, text of each)                                            |
| Browser Design Mode: edit a chip's note in the composer (the chip popover's note box)                                     | `browser-picks --edit <pickId> --note <text>`; read: the printed chip, or `browser-picks`                                   |
| Browser Design Mode: remove a chip from the composer (the chip's X)                                                       | `browser-picks --remove <pickId>`; read: `browser-picks`                                                                    |
| Director's Notes Unified History: search box (same matcher, whole lookback window)                                        | `director-notes history --search <text> [-d <days>] [--json]`                                                               |
| Browser tab: viewport preset (toolbar Viewport control, palette "Browser: Viewport ...")                                  | `browser-viewport <tab> [preset] [-a <agent>] [--json]` (omit the preset to read it)                                        |
| Install updates automatically (Settings -> General -> Updates; a setting, no new verb)                                    | `settings set autoInstallUpdates true\|false`; read: `settings get autoInstallUpdates`                                      |
| Automatic updates: wait for Auto Runs that finish within N hours (a setting, no new verb)                                 | `settings set autoInstallUpdatesMaxWaitHours <hours>`; read: `settings get <key>`                                           |
| Confirm before quitting while agents are working (Settings -> General -> Quit Confirmation; a setting, no new verb)       | `settings set confirmQuitWhileBusy true\|false`; read: `settings get confirmQuitWhileBusy`                                  |
| Browser Design Mode: fold the side bars while it is on (a setting; `settings` covers it, no new verb)                     | `settings set designModeCollapsePanels true\|false`; read: `settings get <key>`                                             |

## Open gaps

Ranked by how often an agent is likely to hit them. None of these are blocked by
a design constraint; they are simply not built yet.

1. **Interrupt a running turn.** Escape stops a busy agent in the UI. There is
   no CLI equivalent and no WS message behind one. This is the largest remaining
   gap: an agent that starts a runaway turn on another agent cannot stop it.
2. **Duplicate an agent.** The context menu's "Duplicate..." opens a modal with
   options (what to copy). `create-agent` can approximate it, but there is no
   one-shot duplicate.
3. **Collapse / expand a group**, and reorder agents in the Left Bar. Pure
   presentation; low value for automation, which is why they are last.
4. **Git actions** (View Git Log / Diff, Pull, Push, Change Branch, Create PR).
   Deliberately not mirrored: these open modals over `useGitAgentActions`, and an
   agent already has `git` and `gh` in its shell, which is strictly more capable.
   Only the modal-opening is unavailable, not the capability.
5. **Wizard and interactive pickers** (New Agent Wizard, Fuzzy File Search,
   Tab Switcher, Search: Messages). These are interactive by definition; the
   underlying data is reachable through `list`, `session show`, and
   `director-notes history`. This includes the New Agent Wizard conversation's
   own controls (attaching files or images to a message, and picking the
   planning model for the rest of the run, #2346): with no CLI surface that
   drives the wizard at all, there is nothing for those to hang off.
6. **Auto Run state in a CLI-built support package.** The desktop's Create
   Debug Package hands main a snapshot of the renderer's in-memory batch store
   (`captureAutoRunSnapshots()`). `support-package` and
   `feedback submit --support-package` are built in main with no renderer round
   trip, so that section reads "unavailable". The Feedback modal's own support
   package checkbox has the same gap today. Closing it needs a main-to-renderer
   request with a response channel.
7. **Context: Compact, Merge Into, Send to Agent.** The WS messages
   (`summarize_context`, `merge_context`, `transfer_context`) and the preload
   listeners exist, but NO renderer code subscribes to
   `onRemoteSummarizeContext` / `onRemoteMergeContext` /
   `onRemoteTransferContext`, so every call times out. Closing it means wiring
   those listeners to the same hooks the tab overlay menu uses, then adding
   `tab compact / merge / transfer`. Do not wrap the dead messages.
8. **Interrupt, precisely.** Beyond "no CLI verb": the only backend (REST
   `POST /api/session/:id/interrupt` -> `remote:interrupt`) signals the
   legacy `${sessionId}-ai` process id, which misses per-tab processes
   (`${sessionId}-ai-${tabId}`). Fix the renderer handler to take a tab id,
   then add `interrupt <agent> [--tab]`.
9. **Expand a diagram or image to the pan/zoom viewer, or zoom inside an image lightbox.** The viewer opens on
   an element already rendered in a transcript or document
   (`openZoomViewer(element)`), and a transcript element has no address the
   CLI can name. The capability is still reachable: `open-file <image>` opens
   the file preview's `ImageViewer`, which shares the same `usePanZoom`, and
   an agent can write a diagram to a `.mmd` file and `open-file` it. Pure
   viewing; there is no result for an agent to read back.
10. **Drag-resized pane sizes kept in renderer localStorage** (the Auto Run
    document dropdown's height via `useResizableDropdownHeight`, the Document
    Graph preview width via `usePersistedPanelWidth`, and a web-desktop
    browser's own Left Bar and Right Bar widths via `sidePanelWidth.ts`). Pure
    view preferences with nothing for an agent to act on; the values never
    reach main, so a verb needs a renderer round trip. Double-click on the grip
    resets the first two. The DESKTOP's side panel widths stay reachable:
    `maestro-cli settings set leftSidebarWidth|rightPanelWidth`.
    The Table of Contents depth (`toc.maxDepth`, `components/Toc/tocDepth.ts`)
    is the same kind of value: it changes only which headings the panel lists.
11. **Log in to a provider account** (Usage Dashboard quota row "Log in",
    palette "Reauthenticate Provider"). The login is an interactive OAuth or
    device-code flow in a PTY, so there is nothing a non-interactive verb could
    complete. The capability is reachable from an agent's shell as
    `CODEX_HOME=<dir> codex login` / `CLAUDE_CONFIG_DIR=<dir> claude` then
    `/login`. Verify the login afterwards with `stats-plan-usage` (it reads
    the cached snapshot; the tab's Refresh re-sample has no verb yet).
12. **Pipeline Graph view selection** (the selector's pipeline / agent / All
    Pipelines choice, and the dashboard's "View in Graph"). `open cue --tab
pipeline` reaches the graph but cannot name what it shows. Pure view state
    on a read-only canvas, with nothing for an agent to read back; the data it
    filters is already readable through `cue pipeline` and `cue list`. Closing
    it means carrying a target through `open_modal` into `CueModal`'s
    `pendingGraphTarget`.
13. **File editor selection and find-bar actions** (right-click a selection
    in the File Preview editor, or in an AI or group chat transcript: Quote in
    Message, Send to Agent, Copy; the find
    bar's Replace / Replace All; a click on a find hit's scrollbar tick, in any
    find bar). Each acts on a live text selection or match in the user's view,
    which the CLI has no handle on. The capabilities are
    reachable without it: an agent reads the file, quotes `path:lines` itself,
    and hands the text over with `dispatch` / `send`; replacing text is an edit
    to the file on disk, which an agent makes directly and `open-file` shows.
14. **Turn browser Design Mode on or off** (address-bar pointer button,
    Cmd+Shift+C, palette "Design Mode: Pick an Element"). The mode only arms
    a hover overlay for a person's pointer; there is nothing for a script to
    point with once it is on. The outcome it leads to, an element or a region
    added to the message, is covered by `browser-pick <tab> --selector <css>`
    or `browser-pick <tab> --rect <x,y,w,h>`, which run the same capture,
    crop, and delivery code as a click or a drag, without the overlay
    (`--queue` sends it as its own queued message, as the card's Queue button
    does).
    The mode is sticky per browser tab (`BrowserTab.designMode`, saved with
    the tab): it survives page loads, tab switches, Add to Message and
    restarts, and only Escape and the toggle turn it off. It is still a mode
    for a person's pointer, so the gap stays open on the same reasoning, and
    no read reports the flag either (`session list --type browser` lists a
    browser tab's id, title, url and visibility, not its mode). Closing it
    means a `browser-design-mode <tab> [on|off] [--json]` verb that writes
    the flag through `updateBrowserTab()`, as the toggle does, and reads it
    back.
    Holding Space to use the page and clicking a crumb in the hover label
    need no verb: both are pointer gestures with no effect of their own, an
    agent drives the page through Coworking (`browser_click`, `browser_type`),
    and `browser-pick --selector` picks any ancestor directly. Dragging the
    box is `--rect` (guest CSS px, the box a drag would draw).
15. **Verify whether a provider CLI is detected after installing it.**
    `install-command <provider>` prints the install command so an agent can run
    it in its own shell, and the desktop refreshes detection on Retry via
    `agents:reprobe`, but there is no `maestro-cli` read verb yet that queries
    `agents:detect` or `agents:reprobe` to report detected provider binaries.
    Agents can check `command -v <binary>` (or `where <binary>` on Windows) in
    their own shell.
16. **List and redeem usage resets** (Usage Dashboard quota rows, **Usage
    resets** block, **Reset now**). Neither the Codex reset credits
    (`agents:getCodexResetCredits` / `agents:consumeCodexResetCredit`) nor the
    Claude reset grants (`agents:getClaudeResetGrants` /
    `agents:consumeClaudeResetGrant`) have a `maestro-cli` verb. The main-process
    primitives take a plain account dir, so a verb is a thin WS route over
    `codex-reset-credits.ts` / `claude-reset-grants.ts`. It must keep the
    renderer's guards: one claim at a time per account, and a confirmation (an
    explicit `--yes`) because a reset is finite and cannot be undone.
17. **AI command mode (a second `!`), and deleting a chat shell card.** An agent
    does not need a model to turn a request into a command line: it writes the
    command and runs it with `dispatch --shell`. Deleting a card shares its path
    with deleting a chat message, which has no verb either.
18. **List an agent's Auto Run documents, and the over-cap warning.** The
    document selector and the Auto Run panel's "Auto Run Folder Too Large"
    banner (a folder with more than `MAX_AUTO_RUN_DOCUMENTS` documents) have
    no read verb: `refresh-auto-run` reports only success. The data is behind
    the `get_auto_run_docs` WS message, which returns the capped list with
    task counts but not `truncated` / `totalFound`. Closing it means returning
    those two fields from that message and adding a verb over it
    (`auto-run docs <agent> --json`).
19. **Select next / previous occurrence (`Cmd+D` / `Cmd+Shift+D`) in a text
    field.** Not a gap to close: it edits the text under the user's caret, the
    same class of keystroke as typing or `Cmd+Z`, and has no state outside the
    focused field. An agent that wants to change every match in a draft edits
    the draft itself (`draft` verbs) or the file. Lives in
    `src/renderer/services/textFieldMultiSelection.ts` and
    `markdownEditor/occurrenceKeymap.ts`.
20. **Open the Run Book, and set "Follow active task".** The Run Book is the
    expanded Auto Run scoped to the running run's documents; the Auto Run card's
    **Run Book** button is the only way in, and `open` reaches only the plain
    expanded view. The Follow toggle has no CLI path (no verb reads or writes
    `autoFollowEnabled`). Lives in `src/renderer/components/RightPanel.tsx`
    (`handleOpenRunBook`) and `src/renderer/components/AutoRun/AutoRunExpandedModal.tsx`
    (`runBook`).

### Audit backlog (2026-09-27)

A full sweep of the palette, shortcuts, context menus, and modals found these
still missing. Grouped, highest value first:

- **Execution queue:** list, remove, edit, reorder, hold, force-send (`queue ...`).
- **Composer:** send images with a prompt (`dispatch --image`); fork a tab from a
  message (`tab fork --at`); resume a stored provider session into a tab
  (`tab new --resume`), read a stored transcript (`session read`).
- **Tabs of every kind:** `tab close/rename/move` resolve AI tabs only; no
  listing of file/terminal/browser tabs; bulk close (others/left/right);
  terminal close, restart, startup command; `read-browser` page text.
- **Tiled tab groups:** rename, break apart, and close group (chip menu and
  palette) have no CLI verbs. `session list` does not expose `tabGroups`, so
  `resolveTabOwner` cannot resolve a group id; the family should land together
  as `tab group list|rename|break-apart|close`, routed through
  `closeTabGroup()` / `breakApartGroup()` so the CLI and the chip share one
  implementation.
- **Playbooks:** update an existing one, export/import `.maestro-playbook.zip`.
- **Group chat:** delete, rename, edit moderator, remove a participant, export.
- **History:** delete an entry, generate a synopsis now, search.
- **Diagnostics:** Process Monitor kill (`process list/kill`), read/clear system
  logs (`logs`), reset stuck busy state, restart agent, retry, re-auth.
- **SSH remotes:** test, edit, enable/disable, set default.
- **Prompts:** edit or reset a Maestro prompt (`prompts set/reset`).
- **Web access:** QR pairing, persistent token (`live on/off/status` and the tunnel are covered).
- **Updates:** check/download/install. (Rollback's list and download are covered by
  `rollback`; its restart is the same install verb missing here.) A CLI install verb must call
  `saveAutoRunsForRestart('update')` (`src/renderer/services/autoRunRestartResume.ts`) first, the
  same as the modal's Restart and Resume, or running Auto Runs will not resume.
- **Quit:** there is no `maestro-cli` quit verb. One must go through `quitApp()`
  (`src/renderer/services/appQuit.ts`), which saves Auto Runs before `confirmQuit()`, as
  `handleConfirmQuit` and the Quit when idle watcher do.
- **Exports:** tab as HTML.
- **Usage Dashboard:** plan usage Refresh (re-sample every account), and the Shortcuts tab's
  keyboard mastery figure (the math lives in `src/renderer/constants/keyboardMastery.ts`, which
  main and the CLI cannot import; move it to `src/shared/` to close this).
- **Media player:** play/pause/next/prev/seek/volume, queue management.
- **Cue:** engine start/stop, stop a run, backups, global settings, rename pipeline.
- **Agents/groups:** worktree folder + scan, group emoji, `remove-agent --erase`.
- **Symphony** contributions; **low value:** devtools, tour, leaderboard,
  `notify clear`, clear terminal, `gist --file`, deep link, reveal in Finder.
