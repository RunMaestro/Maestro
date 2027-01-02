---
title: Keyboard Shortcuts
description: Complete reference for Maestro keyboard shortcuts, tab completion, and mastery tracking.
icon: keyboard
---

## Quick Actions (Cmd+K)

The command palette is your gateway to nearly every action in Maestro. Press `Cmd+K` (Mac) or `Ctrl+K` (Windows/Linux) to open it.

![Command palette](./screenshots/cmd-k-1.png)

## System-Wide Hotkey (Summon Maestro)

Configure a single OS-level hotkey that summons Maestro - bringing the window to the foreground and focusing it - from any application on macOS, Windows, or Linux. It, the [Quick Chat](#quick-chat-hotkey) hotkey, and the two [voice hotkeys](#voice-hotkeys-a-cappella) are the only shortcuts in Maestro that fire while the app is in the background; every other shortcut on this page is in-app.

**To configure:**

1. Open **Settings** (`Cmd+,` / `Ctrl+,`) → **General** tab
2. Find **Global Hotkey to Show Maestro**
3. Click the key capture button and press your desired combo
4. Leave it blank to disable the binding

Tips and gotchas:

- Pick a combo with two modifiers (e.g. `Cmd+Shift+M` / `Win+Shift+M`) to avoid clashing with app shortcuts.
- If the OS or another app already owns the combo, Maestro will surface a registration failure - pick a different binding.
- `Meta` maps to **Cmd** on macOS and **Win** (Super) on Windows/Linux automatically.
- The hotkey works even when Maestro is hidden, minimized, or behind other windows.

## Quick Chat Hotkey

[Quick Chat](./quick-chat) has its own system-wide hotkey, `Opt+Space` on macOS and `Alt+Space` on Windows and Linux by default. It opens a small floating chat window from any app, brings it to the front if it is behind another window, and closes it if it is in front. Change or clear it in **Settings -> Plugins -> Quick Chat -> Settings**.

Inside the Quick Chat window: `Enter` sends, `Shift+Enter` adds a line, `Cmd+N` / `Ctrl+N` starts a new chat (in Daily tab mode it alternates between today's chat and a new tab; otherwise, press it again before typing to switch the first message between Choose tab and New tab), `Cmd+A` / `Ctrl+A` attaches images when the draft is empty (with text, it selects the text), `Cmd+M` / `Ctrl+M` starts or ends the voice session when [A Cappella](./voice-mode) is on, `Cmd+O` / `Ctrl+O` opens the agent picker, `Cmd+T` / `Ctrl+T` opens the tab picker (where the next message goes), `Cmd+Y` / `Ctrl+Y` opens the recent chats to bring one back, `Cmd+S` / `Ctrl+S` keeps the chat as a tab (or makes it temporary again), `Cmd+P` / `Ctrl+P` pins the window on top (or unpins it), `Cmd+Shift+K` / `Ctrl+Shift+K` cycles the agent's thinking (hidden, shown while it works, kept), `Cmd+Shift+T` / `Ctrl+Shift+T` opens the chat as a tab in Maestro, `Cmd+=` / `Cmd+-` / `Cmd+0` (`Ctrl` off macOS) make the conversation text bigger, smaller, or back to normal, `Cmd+Shift+J` / `Ctrl+Shift+J` (your Jump to Bottom binding) jumps back to the latest message, `Esc` closes the window (or, with the picker open, just the picker), `Cmd+W` / `Ctrl+W` closes the window even with the picker open, and ``Cmd+` `` / ``Cmd+Shift+` `` (macOS) switch between Quick Chat and the Maestro windows, leaving Quick Chat up. The [show Maestro hotkey](#system-wide-hotkey-summon-maestro) also closes Quick Chat on its way to the Maestro window.

No two system-wide hotkeys can share a combo. If you set one to a combo another already holds, the second registration fails and Maestro tells you.

## Voice Hotkeys (A Cappella)

[A Cappella](./voice-mode), the voice interface, adds two system-wide hotkeys. Both ship bound, and both register only while A Cappella is on in **Settings -> Plugins**.

| Hotkey                             | Default                   | What it does                                                                                    |
| ---------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------- |
| **Talk to Maestro (Global)**       | `Opt+Cmd+V` / `Win+Alt+V` | Opens a voice session with the Conductor without stealing focus, so you can talk in another app |
| **Talk to Current Agent (Global)** | `Opt+Cmd+A` / `Win+Alt+A` | Brings Maestro forward and opens a voice session bound to the agent you are looking at          |

Press a voice hotkey once to open a session and again to end it. Pressed while a reply is being spoken, it stops the reply and listens. A hold acts as a tap on every platform today.

`Meta` in these defaults is **Cmd** on macOS and **Win** (Super) on Windows and Linux, as for the [show Maestro hotkey](#system-wide-hotkey-summon-maestro). The **Shortcuts** tab spells `Meta` as `Ctrl` off macOS, but the key the OS registers is **Win**.

Rebind either one in **Settings -> Shortcuts**, or under **Hotkeys** in **Settings -> Plugins -> A Cappella -> Settings -> Voice Controls**. They are two views of one binding, and **Voice Controls** also shows whether the OS accepted it. From the command line, `maestro-cli voice start --conductor` and `maestro-cli voice start --agent <agent-id>` do what the two hotkeys do; see [Voice Mode](./voice-mode#the-two-hotkeys) for the rest.

## Global Shortcuts

| Action                        | macOS                   | Windows/Linux             |
| ----------------------------- | ----------------------- | ------------------------- |
| Quick Actions                 | `Cmd+K`                 | `Ctrl+K`                  |
| Agent Switcher                | `Cmd+O`                 | `Ctrl+O`                  |
| Toggle Left Panel             | `Opt+Cmd+Left`          | `Alt+Ctrl+Left`           |
| Toggle Right Panel            | `Opt+Cmd+Right`         | `Alt+Ctrl+Right`          |
| New Agent                     | `Cmd+N`                 | `Ctrl+N`                  |
| New Agent Wizard              | `Cmd+Shift+N`           | `Ctrl+Shift+N`            |
| New Group Chat                | `Opt+Cmd+G`             | `Alt+Ctrl+G`              |
| Remove Agent                  | `Cmd+Shift+Backspace`   | `Ctrl+Shift+Backspace`    |
| Move Agent to Group           | `Opt+Cmd+M`             | `Alt+Ctrl+M`              |
| Open Memory Viewer            | `Cmd+Shift+M`           | `Ctrl+Shift+M`            |
| Jump to Session (1-9, 0=10th) | `Opt+Cmd+1`-`Opt+Cmd+0` | `Alt+Ctrl+1`-`Alt+Ctrl+0` |
| Previous Agent                | `Cmd+[`                 | `Ctrl+[`                  |
| Next Agent                    | `Cmd+]`                 | `Ctrl+]`                  |
| Navigate Back                 | `Cmd+Shift+,`           | `Ctrl+Shift+,`            |
| Navigate Forward              | `Cmd+Shift+.`           | `Ctrl+Shift+.`            |
| Jump to Agent (1-9, 0=10th)   | `Opt+Cmd+NUMBER`        | `Alt+Ctrl+NUMBER`         |
| New Terminal Tab              | `Cmd+J`                 | `Ctrl+J`                  |
| Toggle Input/Output Focus     | `Cmd+.`                 | `Ctrl+.`                  |
| Focus Left Panel              | `Cmd+Shift+A`           | `Ctrl+Shift+A`            |
| Show Shortcuts Help           | `Cmd+/`                 | `Ctrl+/`                  |
| Open Settings                 | `Cmd+,`                 | `Ctrl+,`                  |
| Open Agent Settings           | `Opt+Cmd+,`             | `Alt+Ctrl+,`              |
| View Agent Sessions           | `Cmd+Shift+L`           | `Ctrl+Shift+L`            |
| System Log Viewer             | `Opt+Cmd+L`             | `Alt+Ctrl+L`              |
| System Process Monitor        | `Opt+Cmd+P`             | `Alt+Ctrl+P`              |
| Usage Dashboard               | `Opt+Cmd+U`             | `Alt+Ctrl+U`              |
| Season in Review (Dec, Jan)   | `Opt+Cmd+Shift+R`       | `Alt+Ctrl+Shift+R`        |
| Remote Control Web Interface  | `Opt+Cmd+Shift+W`       | `Alt+Ctrl+Shift+W`        |
| View Execution Queue          | `Cmd+Shift+X`           | `Ctrl+Shift+X`            |
| Review All Draft Messages     | `Opt+Cmd+Shift+D`       | `Alt+Ctrl+Shift+D`        |
| Jump to Nearest Terminal      | `Opt+Cmd+J`             | `Alt+Ctrl+J`              |
| Jump to Bottom                | `Cmd+Shift+J`           | `Ctrl+Shift+J`            |
| Toggle Bookmark               | `Cmd+Shift+B`           | `Ctrl+Shift+B`            |
| Maestro Symphony              | `Opt+Cmd+Y`             | `Alt+Ctrl+Y`              |
| Director's Notes              | `Cmd+Shift+O`           | `Ctrl+Shift+O`            |
| Maestro Cue                   | `Opt+Q`                 | `Alt+Q`                   |
| Maestro Cue Safety            | `Opt+Cmd+Shift+S`       | `Alt+Ctrl+Shift+S`        |
| Computer History              | `Ctrl+Cmd+H`            | `Ctrl+Win+H`              |
| Delegation Graph              | unassigned by default   | unassigned by default     |
| Group Settings                | unassigned by default   | unassigned by default     |
| Set Up Voice Models           | unassigned by default   | unassigned by default     |
| Tasks (Obsidian)              | `Opt+Cmd+X`             | `Alt+Ctrl+X`              |
| Maestro Crew HQ               | `Ctrl+Cmd+C`            | `Ctrl+Win+C`              |
| Show/Hide Concerto Stage      | `Opt+Cmd+C`             | `Alt+Ctrl+C`              |
| Show/Hide All Cadenzas        | `Opt+Cmd+Shift+C`       | `Alt+Ctrl+Shift+C`        |
| Show/Hide Throughput Gauge    | `Opt+Cmd+Shift+T`       | `Alt+Ctrl+Shift+T`        |
| New Sketch Book               | `Opt+Cmd+K`             | `Alt+Ctrl+K`              |
| Show Sketch Books             | `Opt+Cmd+Shift+K`       | `Alt+Ctrl+Shift+K`        |
| Prompt Links                  | `Opt+Cmd+Shift+L`       | `Alt+Ctrl+Shift+L`        |
| Edit Image from Clipboard     | `Opt+Cmd+E`             | `Alt+Ctrl+E`              |
| Forced Parallel Send          | `Cmd+Shift+Enter`       | `Ctrl+Shift+Enter`        |
| Steer Running Turn            | `Opt+Cmd+Enter`         | `Alt+Ctrl+Enter`          |
| Cycle Focus Areas             | `Tab`                   | `Tab`                     |
| Cycle Focus Backwards         | `Shift+Tab`             | `Shift+Tab`               |
| Curtains                      | unassigned by default   | unassigned by default     |
| Agent Modals                  | unassigned by default   | unassigned by default     |

**Curtains** brings a theatre curtain across every Maestro window, with "Intermission" and a count of agents still working. Agents, Auto Run, and Cue keep running behind it. While it is closed it takes every key, so nothing you type reaches the app; press `Enter`, `Escape`, or the Curtains shortcut, or click or tap the curtain, to raise it. It is a screen, not a lock: anyone at the keyboard can raise it. Bind a chord in **Settings** -> **Shortcuts**, or run it from Quick Actions (`Cmd+K`, then "Curtains").

**Agent Modals** lists the [agent modals](./agent-modals) that are waiting or set aside, and the ones that ended in the last day, so you can open one again.

The full-window surfaces in that table (Settings, Usage Dashboard, Director's
Notes, Symphony, Cue, Process Monitor, System Logs, Agent Sessions, Memory, and
the Delegation Graph once you give it a chord in **Settings** → **Shortcuts**)
replace each other rather than stacking, and their hotkeys stay live while one
of them is up. Press `Opt+Cmd+U` from Director's Notes to land on the Usage
Dashboard, then `Cmd+Shift+O` to go straight back. This holds for a rebound
surface too, so a chord you chose yourself behaves the same as the default.

When [Maestro Crew](./crew) is enabled in **Settings > Plugins**, `Ctrl+Cmd+C`
(`Ctrl+Win+C` on Windows/Linux) toggles Crew HQ without intercepting copy
(`Cmd+C` / `Ctrl+C`); **Crew: Open Team Dossiers** and **Crew: Dock / Float Live
Stage** ship unbound and can be bound in **Settings > Shortcuts** or invoked
from Quick Actions (`Cmd+K` / `Ctrl+K`).

When [Native Workbench](./native-workbench) is enabled, these shortcuts open its
surfaces:

| Action                    | macOS             | Windows/Linux      |
| ------------------------- | ----------------- | ------------------ |
| Background Jobs & Workers | `Opt+Cmd+Shift+J` | `Alt+Ctrl+Shift+J` |
| Roles, Modes & Agents     | `Opt+Cmd+Shift+M` | `Alt+Ctrl+Shift+M` |
| Session Tree              | `Opt+Cmd+Shift+B` | `Alt+Ctrl+Shift+B` |
| New Scratchpad Thread     | `Opt+Cmd+N`       | `Alt+Ctrl+N`       |

## Panel Shortcuts

| Action                             | macOS                 | Windows/Linux         |
| ---------------------------------- | --------------------- | --------------------- |
| Go to Files Tab                    | `Cmd+Shift+F`         | `Ctrl+Shift+F`        |
| Go to History Tab                  | `Cmd+Shift+H`         | `Ctrl+Shift+H`        |
| Go to Auto Run Tab                 | `Cmd+Shift+1`         | `Ctrl+Shift+1`        |
| Toggle Edit/Preview (Markdown)     | `Cmd+E`               | `Ctrl+E`              |
| Toggle Chat Plain Text / Formatted | unassigned by default | unassigned by default |
| Run Auto Run                       | `Cmd+Shift+2`         | `Ctrl+Shift+2`        |
| Auto Run Expanded Preview          | `Cmd+Shift+3`         | `Ctrl+Shift+3`        |
| Insert Checkbox (Auto Run)         | `Cmd+L`               | `Ctrl+L`              |
| Git: View Diff                     | `Cmd+Shift+D`         | `Ctrl+Shift+D`        |
| Git: View Log                      | `Cmd+Shift+G`         | `Ctrl+Shift+G`        |
| Git: Pull                          | unassigned by default | unassigned by default |
| Git: Push                          | unassigned by default | unassigned by default |
| Git: Change Branch                 | unassigned by default | unassigned by default |
| Git: Create Pull Request           | unassigned by default | unassigned by default |
| Refresh Files, Git, History        | `Opt+Cmd+R`           | `Alt+Ctrl+R`          |
| Fuzzy File Search                  | `Cmd+G`               | `Ctrl+G`              |

`Cmd+E` toggles edit and preview on a markdown File Preview, in the Memories
viewer (`Cmd+Shift+M`), and on the Maestro Prompts tab in Settings. The last two
open on the rendered document. Inside the Memories viewer, `Cmd+G` graphs the memories and `Cmd+U` toggles the unlinked
filter, in place of their usual meanings.

`Cmd+E` does not touch the chat. To switch the chat between formatted markdown
and plain text, click the eye / page icon on any message, or bind **Toggle Chat
Plain Text / Formatted** in Settings > Shortcuts. In the command palette,
**Toggle Edit/Preview** switches the chat when no file tab is active. The
setting covers every chat at once, and each switch shows a short notice that
names the new state and how to switch back.

**Git: Pull**, **Git: Push**, **Git: Change Branch**, and **Git: Create Pull Request** ship
unbound. They run against the active agent's repository, exactly as the branch
pill's dropdown and the command palette (`Cmd+K`) do, and two of them write to a
remote, so Maestro does not claim four chords for them out of the box. Bind any
of them in **Settings** -> **Shortcuts** and the chord appears on the matching
branch-pill row and palette entry.

`Opt+Cmd+R` reloads the file tree, git status, worktree list, and history for
the active agent in one press. When a File Preview is open it re-reads that file
from disk too, so everything on screen comes back fresh in one chord. A file you
have unsaved edits in is left alone: the reload would discard them without
asking, and the on-disk-change banner is where that question belongs. Plain
`Cmd+R` is reserved: Maestro blocks it so the window can never reload out from
under a running agent.

## Editing Several Matches at Once

These work in every text box in Maestro: the message box, Group Chat, the
Prompt Composer, Auto Run and Memory documents, the File Preview editor, and
every field in Settings, Cue, and the wizards.

| Action                               | macOS            | Windows/Linux    |
| ------------------------------------ | ---------------- | ---------------- |
| Select the word, then the next match | `Cmd+D`          | `Ctrl+D`         |
| Select the previous match            | `Cmd+Shift+D`    | `Ctrl+Shift+D`   |
| Move every cursor                    | `Left` / `Right` | `Left` / `Right` |
| Back to one selection                | `Esc`            | `Esc`            |

Double-click a word (or press `Cmd+D` with the caret in it), press `Cmd+D` for
each next match you want, then type: every selected match changes at once, and
one `Cmd+Z` undoes the whole edit. Backspace, Delete, paste, and cut act on
every match too, and copying puts one match per line on the clipboard. A
selection that is exactly one word matches whole words only.

`Cmd+Shift+D` selects the previous match only while text is selected. With a
bare caret it stays **Git: View Diff**. Clicking, `Up` / `Down`, or `Cmd+A`
goes back to a single selection.

## File Editor

These work while the File Preview editor (`Cmd+E` on a file) has focus. See
[Editing Files](./file-editor) for everything the editor does.

| Action                         | macOS                            | Windows/Linux                     |
| ------------------------------ | -------------------------------- | --------------------------------- |
| Save                           | `Cmd+S`                          | `Ctrl+S`                          |
| Accept completion              | `Tab` or `Enter`                 | `Tab` or `Enter`                  |
| Open completion list           | `Ctrl+Space`                     | `Ctrl+Space`                      |
| Toggle comment                 | `Cmd+/`                          | `Ctrl+/`                          |
| Add cursor at next occurrence  | `Cmd+D`                          | `Ctrl+D`                          |
| Add cursor at previous match   | `Cmd+Shift+D` (text selected)    | `Ctrl+Shift+D` (text selected)    |
| Add a cursor                   | `Opt+Click`                      | `Alt+Click`                       |
| Column (rectangular) selection | `Shift+Opt+Drag`                 | `Shift+Alt+Drag`                  |
| Back to one cursor             | `Esc`                            | `Esc`                             |
| Move line up / down            | `Opt+Up` / `Opt+Down`            | `Alt+Up` / `Alt+Down`             |
| Duplicate line up / down       | `Shift+Opt+Up` / `Down`          | `Shift+Alt+Up` / `Down`           |
| Indent / outdent selection     | `Tab` / `Shift+Tab`              | `Tab` / `Shift+Tab`               |
| Find / replace                 | `Cmd+F`, then `Tab` to Replace   | `Ctrl+F`, then `Tab` to Replace   |
| Replace current match          | `Enter` in the Replace field     | `Enter` in the Replace field      |
| Replace all                    | `Cmd+Enter` in the Replace field | `Ctrl+Enter` in the Replace field |
| Back to preview                | `Esc` or `Cmd+E`                 | `Esc` or `Ctrl+E`                 |

`Cmd+/` is Show Shortcuts everywhere else; inside the editor it toggles a
comment. `Cmd+[` and `Cmd+]` keep switching agents, so indent with `Tab` and
`Shift+Tab` instead. With **Vim keybindings** on, `Esc` returns to Vim's normal
mode, and `Cmd+E` leaves the editor.

## Git Diff Review

These work while the Git Diff viewer is open over an agent that can take a
review. See [Reviewing Diffs](./diff-review).

| Action                        | macOS                     | Windows/Linux             |
| ----------------------------- | ------------------------- | ------------------------- |
| Move the line cursor          | `Down` / `Up`             | `Down` / `Up`             |
| Extend the line selection     | `Shift+Down` / `Shift+Up` | `Shift+Down` / `Shift+Up` |
| Comment on the selected lines | `C`                       | `C`                       |
| Save the comment              | `Cmd+Enter`               | `Ctrl+Enter`              |
| Send the review               | `Cmd+Shift+Enter`         | `Ctrl+Shift+Enter`        |

## Group Chat

A group chat has no tab strip, so the tab-cycle chord switches the right panel instead.

Team Chat / Moderator Only switches how much of the room you read. Moderator Only hides the delegations the moderator sends to agents and the replies they send back, in both the transcript and the History tab, leaving just your own conversation with the moderator. Nothing stops or is deleted: the agents keep working and every message is still logged, so switching back shows the full record.

The composer and queue chords work in a room as they do in an AI tab. **Steer Running Turn** (`Opt+Cmd+Enter` / `Alt+Ctrl+Enter`) types your draft into the round in progress, or, with an empty draft, the newest queued message. A draft the round cannot take is queued instead. **Edit Last Queued Message** (`Cmd+Shift+E` / `Ctrl+Shift+E`) opens the newest message in the room's queue. **Forced Parallel Send** has no room equivalent: the moderator takes one message at a time.

| Action                       | macOS                          | Windows/Linux                    |
| ---------------------------- | ------------------------------ | -------------------------------- |
| Team Chat / Moderator Only   | `Opt+Cmd+Shift+G`              | `Alt+Ctrl+Shift+G`               |
| Cycle Participants / History | `Cmd+Shift+[` or `Cmd+Shift+]` | `Ctrl+Shift+[` or `Ctrl+Shift+]` |
| Go to Participants Tab       | `Cmd+Shift+F`                  | `Ctrl+Shift+F`                   |
| Go to History Tab            | `Cmd+Shift+H`                  | `Ctrl+Shift+H`                   |
| Move Through History Entries | `Up` / `Down`                  | `Up` / `Down`                    |
| Jump to the Selected Entry   | `Enter`                        | `Enter`                          |
| Filter History               | `Cmd+F`                        | `Ctrl+F`                         |

Cycling to History gives the list keyboard focus, so `Up` / `Down` walk the entries
right away and the list scrolls to keep the selected entry on screen.

## AI Tab Shortcuts

These shortcuts work in AI Terminal mode and affect the current tab:

| Action                      | macOS                 | Windows/Linux         |
| --------------------------- | --------------------- | --------------------- |
| Toggle Save to History      | `Cmd+S`               | `Ctrl+S`              |
| Toggle Read-Only Mode       | `Cmd+R`               | `Ctrl+R`              |
| Toggle Show Thinking        | `Cmd+Shift+K`         | `Ctrl+Shift+K`        |
| Toggle Tab Star             | `Cmd+Shift+S`         | `Ctrl+Shift+S`        |
| Toggle Pinned Messages      | `Ctrl+Cmd+P`          | `Ctrl+Win+P`          |
| Toggle Tab Unread           | `Cmd+Shift+U`         | `Ctrl+Shift+U`        |
| Filter Unread Agents        | `Opt+U`               | `Alt+U`               |
| Filter Unread Tabs          | `Cmd+U`               | `Ctrl+U`              |
| Unread Only (Agents + Tabs) | unassigned by default | unassigned by default |
| Next Unread/Draft Tab       | `Opt+Cmd+Down`        | `Alt+Ctrl+Down`       |
| Previous Unread/Draft Tab   | `Opt+Cmd+Up` (twice)  | `Alt+Ctrl+Up` (twice) |
| Open Image Carousel         | `Cmd+Y`               | `Ctrl+Y`              |
| Open Image Organizer        | `Cmd+Shift+Y`         | `Ctrl+Shift+Y`        |
| Open Prompt Composer        | `Cmd+Shift+P`         | `Ctrl+Shift+P`        |

Inside a group chat, **Toggle Tab Unread** marks the room itself unread (or read) in the Left Bar. The dot stays until you open the room again.

Toggle states are saved per-tab. See [Input Toggles](./general-usage#input-toggles) for details on configuring defaults.

### Walking Unread and Draft Tabs

`Opt+Cmd+Down` walks forward through every tab that is unread, holds an unsent draft, or has an unfinished inline wizard. It prefers a tab in the agent you are already on, then moves to the next agent in the sidebar's visible order, wrapping around at the end.

Walking backward is on the second press of `Opt+Cmd+Up`. The first press brings the current tab into focus in the tab bar and centers it. Once it is centered and focused, that press has nothing left to do, so pressing it again walks backward instead: the tab nearest the left of the strip, then the previous agent, wrapping around at the start. It is the exact mirror of `Opt+Cmd+Down`, so pressing one and then the other returns you to where you started.

If you scroll the tab strip away while the tab header still holds focus, the next press re-centers it rather than jumping, so you never lose the "show me where I am" behavior.

**Previous Unread/Draft Tab** is also its own entry in the command palette (`Cmd+K`) and in **Settings** → **Shortcuts**, where you can give it a dedicated chord if you would rather not press `Opt+Cmd+Up` twice. It ships unbound because the second press already reaches it.

## Tab Management Shortcuts

| Action                       | macOS                   | Windows/Linux             |
| ---------------------------- | ----------------------- | ------------------------- |
| New Tab                      | `Cmd+T`                 | `Ctrl+T`                  |
| New Browser Tab              | `Cmd+B`                 | `Ctrl+B`                  |
| New File Tab                 | `Opt+N`                 | `Alt+N`                   |
| New Terminal Tab             | `Ctrl+Shift+` + `` ` `` | `Ctrl+Shift+` + `` ` ``   |
| Focus Browser Address Bar    | `Cmd+L`                 | `Ctrl+L`                  |
| Find in Browser Tab          | `Cmd+F`                 | `Ctrl+F`                  |
| Toggle Browser Design Mode   | `Cmd+Shift+C`           | `Ctrl+Shift+C`            |
| Focus Active Tab             | `Opt+Cmd+Up`            | `Alt+Ctrl+Up`             |
| Snooze Tab                   | `Opt+Cmd+S`             | `Alt+Ctrl+S`              |
| Change Tabs Model and Effort | `Opt+Cmd+.`             | `Alt+Ctrl+.`              |
| Show Snoozed Tabs            | unassigned by default   | unassigned by default     |
| Tab Cleanup Suggestions      | unassigned by default   | unassigned by default     |
| Did You Know?                | unassigned by default   | unassigned by default     |
| Show last Auto Run programme | unassigned by default   | unassigned by default     |
| Move Tab to First            | `Cmd+Opt+[`             | `Ctrl+Alt+[`              |
| Move Tab to Last             | `Cmd+Opt+]`             | `Ctrl+Alt+]`              |
| Close Tab                    | `Cmd+W`                 | `Ctrl+W`                  |
| Close All Tabs               | `Cmd+Shift+W`           | `Ctrl+Shift+W`            |
| Close Other Tabs             | `Opt+Cmd+W`             | `Alt+Ctrl+W`              |
| Close Tabs to Left           | `Cmd+Shift+Opt+[`       | `Ctrl+Shift+Alt+[`        |
| Close Tabs to Right          | `Cmd+Shift+Opt+]`       | `Ctrl+Shift+Alt+]`        |
| Reopen Closed Tab            | `Cmd+Shift+T`           | `Ctrl+Shift+T`            |
| Previous Tab                 | `Cmd+Shift+[`           | `Ctrl+Shift+[`            |
| Next Tab                     | `Cmd+Shift+]`           | `Ctrl+Shift+]`            |
| Tab Switcher                 | `Opt+Cmd+T`             | `Alt+Ctrl+T`              |
| Rename Tab                   | `Cmd+Shift+R`           | `Ctrl+Shift+R`            |
| Rename Tab Group             | unassigned by default   | unassigned by default     |
| Go to Tab 1-9                | `Cmd+1` through `Cmd+9` | `Ctrl+1` through `Ctrl+9` |
| Go to Last Tab               | `Cmd+0`                 | `Ctrl+0`                  |

In a group chat there are no AI tabs, so `Cmd+Shift+[` / `Cmd+Shift+]` walk the
Right Bar instead, switching between the Participants and History panels. The Right
Bar opens if it was closed.

Any window with its own row of tabs takes `Cmd+Shift+[` / `Cmd+Shift+]` for those tabs
while it is open: Settings, Maestro Cue, the Usage Dashboard, Director's Notes, Symphony,
the Playbook Exchange, Auto Run (Spec or Goal), the Execution Queue and Draft Messages
(Current Agent or All Agents), Search (All, Messages or Tabs), the Tab Switcher, Git Log
(List or Graph), Git Diff (one file per tab), the Agent Run Dashboard, Pianola, Merge Session, File Search (its category
pills), and the wizard's document review. When one of these opens on top of another,
the one on top takes the keys.

Inside the **Change Tabs Model and Effort** console, `Cmd+R` / `Ctrl+R` re-reads the model list, so a model you just installed shows up without leaving the console. See [Changing a Tab's Model and Effort](./general-usage#changing-a-tabs-model-and-effort). The console also offers **Auto**, which lets the model router pick the tier and effort of each turn (`maestro-cli tab model <tab-id> auto`). See [Model routing and Auto](./local-models#model-routing-and-auto). [Model source](./local-models#model-source) and [Tiers](./local-models#tiers) have no shortcut of their own: set them on the **Models** tab of the agent's settings (**Open Agent Settings**, `Opt+Cmd+,`), or with `maestro-cli update-agent <agent-id> --model-source <target>` and `--tier <tier=target>`.

**Focus Active Tab** presses twice: the first press centers and focuses the current tab header, the second walks backward through unread and draft tabs. See [Walking Unread and Draft Tabs](#walking-unread-and-draft-tabs).

### Browser Design Mode

These work while [Browser Design Mode](./browser-design-mode) is on in a browser tab. `Cmd+Shift+C` / `Ctrl+Shift+C` (in the table above) turns the mode itself on and off, and it stays on for that tab until you turn it off.

| Action                                                   | macOS          | Windows/Linux  |
| -------------------------------------------------------- | -------------- | -------------- |
| Use the page; release to pick again                      | `Space` (hold) | `Space` (hold) |
| Select the parent of the outlined element                | `Up arrow`     | `Up arrow`     |
| Go back toward the element under the pointer             | `Down arrow`   | `Down arrow`   |
| Pick the outlined element                                | `Enter`        | `Enter`        |
| Cancel a drag, close the pick card, or leave Design Mode | `Esc`          | `Esc`          |

While you hold `Space`, the page gets the pointer, so you can follow a link or open a menu without leaving Design Mode. `Space` in the pick card's note or on a focused button is an ordinary key.

To pick a region instead of one element, drag a box over the page. Release to open the region's card, or press `Esc` before you release to cancel the drag.

#### Pick Card

These work in the note field of the card that opens when you pick an element or a region.

| Action                                    | macOS         | Windows/Linux |
| ----------------------------------------- | ------------- | ------------- |
| Add to the message and go to the chat     | `Enter`       | `Enter`       |
| Add to the message and keep picking       | `Cmd+Enter`   | `Ctrl+Enter`  |
| Queue as its own message and keep picking | `Opt+Enter`   | `Alt+Enter`   |
| New line in the note                      | `Shift+Enter` | `Shift+Enter` |

A queued pick goes to the agent's [execution queue](./general-usage#message-queue) as a separate message and leaves your message box alone. The **Queue** button on the card does the same.

### Tab Switcher

The Tab Switcher provides fuzzy search across all open tabs with quick navigation:

![Tab Switcher](./screenshots/tab-search.png)

- **Search** - Type to filter tabs by name or session ID
- **Quick select** - Press `1-9` to jump directly to a numbered tab
- **Navigate** - Use `Up/Down Arrow` to move through results
- **Select** - Press `Enter` to switch to the highlighted tab
- **Close** - Press `Cmd+W` (`Ctrl+W` on Windows/Linux) to close the highlighted tab, or click the X on any row. The switcher stays open, so you can close several in a row
- **Status dot** - Yellow for a tab that is working, red for unread messages, green for the active tab
- **Context info** - Each tab shows token count, cost, and context usage

The bulk close operations (Close All, Close Others, Close Left, Close Right) are also available via the [Tab Menu](./context-management#tab-close-operations) hover overlay and Quick Actions (`Cmd+K`).

In the **Snooze Tab** dialog, `Cmd+Enter` (`Ctrl+Enter` on Windows/Linux) sets the snooze from anywhere in the dialog - including the note and prompt fields, where plain `Enter` stays a newline.

### Pane Shortcuts (Tiled Tabs)

These act on the tiled set showing in the Main Panel. See [Tiling Tabs](./general-usage#tiling-tabs) for what tiling is and how to create one.

| Action                    | macOS              | Windows/Linux      |
| ------------------------- | ------------------ | ------------------ |
| Focus Pane Left           | `Ctrl+Cmd+Left`    | `Ctrl+Win+Left`    |
| Focus Pane Right          | `Ctrl+Cmd+Right`   | `Ctrl+Win+Right`   |
| Focus Pane Up             | `Ctrl+Cmd+Up`      | `Ctrl+Win+Up`      |
| Focus Pane Down           | `Ctrl+Cmd+Down`    | `Ctrl+Win+Down`    |
| Focus Previous Pane       | `Opt+[`            | `Alt+[`            |
| Focus Next Pane           | `Opt+]`            | `Alt+]`            |
| Split Pane (Side by Side) | `Ctrl+Cmd+D`       | `Ctrl+Win+D`       |
| Split Pane (Stacked)      | `Ctrl+Cmd+Shift+D` | `Ctrl+Win+Shift+D` |
| Maximize / Restore Pane   | `Ctrl+Cmd+Z`       | `Ctrl+Win+Z`       |
| Rebalance Panes           | `Ctrl+Cmd+=`       | `Ctrl+Win+=`       |
| Close Focused Pane        | `Ctrl+Cmd+W`       | `Ctrl+Win+W`       |
| Tile New AI Chat Below    | `Ctrl+Cmd+T`       | `Ctrl+Win+T`       |
| Tile New Browser Below    | `Ctrl+Cmd+B`       | `Ctrl+Win+B`       |
| Tile New File Below       | `Ctrl+Cmd+F`       | `Ctrl+Win+F`       |
| Tile New Terminal Below   | `Ctrl+Cmd+J`       | `Ctrl+Win+J`       |

<Note>
The pane family deliberately requires **both** Ctrl and Cmd so it can never collide with the plain-Cmd equivalents (`Cmd+W` closes a tab, `Ctrl+Cmd+W` closes a pane). On Windows and Linux the second modifier is the Windows / Super key.
</Note>

Focus arrows move to the pane nearest in that direction and stop at the edge of the layout. The previous/next pair cycles through every pane in order and wraps around, which is the reliable way through an uneven grid.

Maximize expands the focused pane to fill the panel and hides the rest; press it again to restore the layout. Rebalance resets every split to equal sizes after you have dragged dividers around.

Closing a pane returns its tab to the tab bar rather than closing it. When only one pane is left the group dissolves and that tab goes back to the bar too.

Each of the four also has a key of its own, on `Ctrl+Cmd` beside the rest of the pane family. The letter is the same one the plain "new tab" chord uses, so the tiled twin is that letter with one more modifier: `Cmd+T` opens a new AI chat, `Ctrl+Cmd+T` splits the view and puts one in the bottom half. You can also run **Tile New AI Chat / Browser / File / Terminal Below** from Quick Actions (`Cmd+K` / `Ctrl+K`) - type `tile` to see all four.

A freshly tiled pane takes the keyboard, and the caret lands in whatever that pane's input is: the chat box for an AI tab, the command prompt for a terminal, the address bar (URL selected) for a browser, the editor for a file. See [Tiling Tabs](./general-usage#tiling-tabs).

## Input & Output

| Action                   | Key                                               |
| ------------------------ | ------------------------------------------------- |
| Send Message             | `Enter` or `Cmd+Enter` (configurable in Settings) |
| Multiline Input          | `Shift+Enter`                                     |
| Edit Last Queued Message | `Cmd+Shift+E` / `Ctrl+Shift+E`                    |
| Navigate Command History | `Up Arrow` while in input                         |
| Slash Commands           | Type `/` to open autocomplete                     |
| Focus Output             | `Esc` while in input                              |
| Focus Input              | `Esc` while in output                             |
| Open Output Search       | `Cmd+F` while in output                           |
| Search All Agents        | `Opt+Cmd+F` / `Alt+Ctrl+F`                        |
| Scroll Output            | `Up/Down Arrow` while in output                   |
| Prev/Next Message        | `Shift+Up/Down Arrow` while in output             |
| Page Up/Down             | `Alt+Up/Down Arrow` while in output               |
| Jump to Top/Bottom       | `Cmd+Up/Down Arrow` while in output               |

## Font Zoom

| Action     | macOS         | Windows/Linux  |
| ---------- | ------------- | -------------- |
| Zoom In    | `Cmd+=`       | `Ctrl+=`       |
| Zoom Out   | `Cmd+-`       | `Ctrl+-`       |
| Reset Zoom | `Cmd+Shift+0` | `Ctrl+Shift+0` |

Zoom is a multiplier over every surface at once, so the sizes you set for the
interface, AI chat, terminal, file preview, and file editor keep their relative
proportions as you scale. Reset returns the zoom to 100% and leaves those
per-surface sizes exactly as you set them - to restore the sizes themselves, use
**Factory Reset Fonts** at the top of Settings -> Display.

## Command Terminal

| Action         | macOS         | Windows/Linux  |
| -------------- | ------------- | -------------- |
| Clear Terminal | `Cmd+Shift+K` | `Ctrl+Shift+K` |

### Tab Completion

The Command Terminal - and the AI chat while in [command mode](./general-usage#command-mode) - provides intelligent tab completion for faster command entry:

| Action                 | Key                                            |
| ---------------------- | ---------------------------------------------- |
| Open Tab Completion    | `Tab` (when there's input text)                |
| Navigate Suggestions   | `Up/Down Arrow`                                |
| Select Suggestion      | `Enter`                                        |
| Cycle Filter Types     | `Tab` (while dropdown is open, git repos only) |
| Cycle Filter Backwards | `Shift+Tab` (while dropdown is open)           |
| Close Dropdown         | `Esc`                                          |

**Completion Sources:**

- **History** - Previous shell commands from your session. In command mode this is your prior command-mode commands, so `Tab` on an empty line lists what you have run before
- **Files/Folders** - Files and directories in your current working directory. In command mode this is the agent's working directory, which is where the command actually runs
- **Git Branches** - Local and remote branches (git repos only)
- **Git Tags** - Available tags (git repos only)

In git repositories, filter buttons appear in the dropdown header allowing you to filter by type (All, History, Branches, Tags, Files). Use `Tab`/`Shift+Tab` to cycle through filters or click directly.

## Command Mode (AI Terminal)

`!` in an empty AI composer climbs one rung of the [command mode](./general-usage#command-mode) ladder; `Esc` climbs back down. The composer never loses focus.

| Action                         | Key                                       |
| ------------------------------ | ----------------------------------------- |
| Enter command mode             | `!` (empty composer)                      |
| Enter AI command mode          | `!` again (empty command line)            |
| Step back one rung             | `Esc` or `Backspace` (empty command line) |
| Run the command / ask for one  | `Enter`                                   |
| Send a message starting with ! | `\!` (the backslash is removed on send)   |

When AI command mode proposes a command, the card owns the keyboard until you answer it:

| Action             | Key                |
| ------------------ | ------------------ |
| Run the command    | `Y`                |
| Decline it         | `N` or `Esc`       |
| Move Run / Cancel  | `Left/Right Arrow` |
| Take the selection | `Enter`            |

## @ Mentions (AI Terminal & Group Chat)

Use `@` in AI chat and Group Chat rooms to reference files or mention agents:

| Action                    | Key                                                                           |
| ------------------------- | ----------------------------------------------------------------------------- |
| Open Mention Picker       | Type `@` followed by a search term                                            |
| Navigate Suggestions      | `Up/Down Arrow`                                                               |
| Select Suggestion         | `Tab` or `Enter`                                                              |
| Complete @agent Reference | `Tab` (picker closed: completes single match, or reopens picker for multiple) |
| Close Dropdown            | `Esc`                                                                         |

**Example**: Type `@readme` to see matching files, or type `@backend` and press `Tab` to complete the agent mention into your prompt.

## Navigation & Search

| Action                          | macOS                              | Windows/Linux                      |
| ------------------------------- | ---------------------------------- | ---------------------------------- |
| Navigate Agents                 | `Up/Down Arrow` while in sidebar   | `Up/Down Arrow` while in sidebar   |
| Select Agent                    | `Enter` while in sidebar           | `Enter` while in sidebar           |
| Filter Agents (in Left Panel)   | `Cmd+F`                            | `Ctrl+F`                           |
| Navigate Files                  | `Up/Down Arrow` while in file tree | `Up/Down Arrow` while in file tree |
| Preview Fonts (Settings)        | `Up/Down Arrow` on a font picker   | `Up/Down Arrow` on a font picker   |
| Extend File Selection           | `Shift+Up/Down Arrow` in file tree | `Shift+Up/Down Arrow` in file tree |
| Multi-select Files              | `Cmd+Click` / `Shift+Click`        | `Ctrl+Click` / `Shift+Click`       |
| Filter Files (in Files tab)     | `Cmd+F`                            | `Ctrl+F`                           |
| Filter History (in History tab) | `Cmd+F`                            | `Ctrl+F`                           |
| Jump to Entry Session (History) | `Cmd+Enter` on selected entry      | `Ctrl+Enter` on selected entry     |
| Search Output (in Main Window)  | `Cmd+F`                            | `Ctrl+F`                           |
| Search (All Agents)             | `Opt+Cmd+F`                        | `Alt+Ctrl+F`                       |
| Search System Logs              | `Cmd+F`                            | `Ctrl+F`                           |
| Search Director's Notes         | `Cmd+F`                            | `Ctrl+F`                           |
| Open File Preview               | `Enter` on selected file           | `Enter` on selected file           |
| Navigate Queued Messages        | `Up/Down Arrow` in Execution Queue | `Up/Down Arrow` in Execution Queue |
| Queued Message Actions          | `Enter` in Execution Queue         | `Enter` in Execution Queue         |
| Close Preview/Filter/Modal      | `Esc`                              | `Esc`                              |

### Searching Message History

Two searches cover your conversations, both reachable from the magnifying-glass
menu in the tab bar and both supporting plain text or regex:

| Search   | Shortcut                   | Scope                                                                |
| -------- | -------------------------- | -------------------------------------------------------------------- |
| Find bar | `Cmd+F` / `Ctrl+F`         | The tab you're currently viewing                                     |
| Search   | `Opt+Cmd+F` / `Alt+Ctrl+F` | Every agent's tabs, open and recently closed. See [Search](./search) |

The Find bar highlights matches inline; `Enter` and `Shift+Enter` step through
them. Search lists hits from every agent; choosing one switches to that agent and
tab, scrolls to the message, flashes it, and seeds that tab's Find bar with the
same query. It is also **Search** in the command palette, where typing a query
first offers **Search for "..."**.

When [Semantic search](./local-models#semantic-search) has a source, Search
and the History filter box (`Cmd+F` / `Ctrl+F` in the History tab) gain
a **Semantic** toggle that searches by meaning. It has no shortcut of its own,
and regex is not offered while it is on.

See [Searching Message History](./general-usage#searching-message-history) for
the full walkthrough.

## File Preview

| Action                              | macOS           | Windows/Linux   |
| ----------------------------------- | --------------- | --------------- |
| Copy File Path                      | `Cmd+P`         | `Ctrl+P`        |
| Open Search                         | `Cmd+F`         | `Ctrl+F`        |
| Toggle Table of Contents (Markdown) | `Cmd+\`         | `Ctrl+\`        |
| Toggle Document Chat                | `Cmd+Shift+\`   | `Ctrl+Shift+\`  |
| Jump to Heading (Markdown)          | `#`             | `#`             |
| Go Back                             | `Cmd+Left`      | `Ctrl+Left`     |
| Go Forward                          | `Cmd+Right`     | `Ctrl+Right`    |
| Scroll                              | `Up/Down Arrow` | `Up/Down Arrow` |
| Zoom Preview Text In                | `+` or `=`      | `+` or `=`      |
| Zoom Preview Text Out               | `-` or `_`      | `-` or `_`      |
| Reset Preview Zoom                  | `0`             | `0`             |
| Close                               | `Esc`           | `Esc`           |

`#` opens the heading palette: every heading in the document, in the order it
appears, with a fuzzy filter on top. Type a few characters of a section name,
move with `Up`/`Down` (`PgUp`/`PgDn` to skip further), and press `Enter` to jump
there. It reads the same list as the Table of Contents, so use whichever suits
the moment - the ToC to browse, the palette to go straight to a section by name.
Like the zoom keys below it is bare, so it never fires while you are typing in
the find bar or editing the document. The same list is in the command palette as
**Jump to Heading**, offered only while a markdown file is open in preview.

The three zoom keys are bare - no modifier - and are distinct from the app-wide
`Cmd+=` / `Cmd+-` in [Font Zoom](#font-zoom), which scales the whole interface.
They apply only where the zoom moves type (markdown, code, and text views), and
they never fire while you are typing, so the find bar and the markdown editor
keep those keys. The same steps are available from the zoom pill that rests in
the top-right corner of the preview.

`Cmd+Shift+\` / `Ctrl+Shift+\` opens and closes the
[document chat](./general-usage#chatting-with-a-document) panel, the Shift twin
of the Table of Contents chord. It is offered on any file with text in it, and
the command palette has it as **File: Chat with Document**,
and `maestro-cli open-file <path> --chat` opens a file with it showing. In the panel,
`Enter` sends and `Shift+Enter` starts a new line. `Esc` closes the panel;
clicking outside it does not, so you can scroll and select in the document with
the chat open.

### CSV Row Detail

Available while previewing a `.csv` or `.tsv` file. See
[CSV and TSV Tables](./general-usage#csv-and-tsv-tables) for the full
walkthrough.

The field list is focused on open, so these work without clicking first.

| Action               | macOS                 | Windows/Linux         |
| -------------------- | --------------------- | --------------------- |
| Open row detail view | `Double-click`        | `Double-click`        |
| Previous / next row  | `Left/Right Arrow`    | `Left/Right Arrow`    |
| Scroll fields        | `Up/Down Arrow`       | `Up/Down Arrow`       |
| Scroll by screen     | `PageUp` / `PageDown` | `PageUp` / `PageDown` |
| Jump to top / bottom | `Home` / `End`        | `Home` / `End`        |
| Focus the filter     | `/`                   | `/`                   |
| Leave the filter     | `Enter`               | `Enter`               |
| Close row detail     | `Esc`                 | `Esc`                 |

## Sketch Book

| Action                   | macOS         | Windows/Linux  |
| ------------------------ | ------------- | -------------- |
| Open or Hide Collaborate | `Cmd+Shift+I` | `Ctrl+Shift+I` |
| Add link                 | `Cmd+Opt+B`   | `Ctrl+Alt+B`   |
| Open a file              | `Cmd+Opt+O`   | `Ctrl+Alt+O`   |
| Reset zoom               | `Shift+0`     | `Shift+0`      |
| Send to back             | `Cmd+Opt+[`   | `Ctrl+Alt+[`   |
| Bring to front           | `Cmd+Opt+]`   | `Ctrl+Alt+]`   |

These work while focus is in a Sketch tab, so they take the chord from no
other surface. The same Collaborate action is **Collaborate...** in the canvas
menu and the **Collaborate** button at the canvas's top right. Excalidraw's
own canvas shortcuts are listed under **Help** (`?`) in the canvas.

On the canvas, a chord that Excalidraw and Maestro both use is Excalidraw's,
with three exceptions that stay Maestro's: tab switching (Previous and Next
Tab, the Tab Switcher, Go to Tab 1-9, Go to Last Tab), Quick Actions, and
Switch Agent. They follow your own bindings. The Excalidraw actions that used
those chords moved to the ones in the table above (Add link was `Cmd+K`, Open
was `Cmd+O`, Reset zoom was `Cmd+0`, and on Windows and Linux, Send to back
and Bring to front were `Ctrl+Shift+[` and `]`), and the canvas's Help dialog
and menu show the new chords.

### SQLite Query

Available in the SQL editor of a SQLite database preview. See
[SQLite Viewer](./sqlite-viewer).

| Action        | macOS       | Windows/Linux |
| ------------- | ----------- | ------------- |
| Run the query | `Cmd+Enter` | `Ctrl+Enter`  |

### SQLite Cell Editor

Available while previewing a SQLite database with **Enable editing** on.
Double-click a cell to open its editor.

| Action               | macOS               | Windows/Linux        |
| -------------------- | ------------------- | -------------------- |
| Save the cell        | `Enter` or `Tab`    | `Enter` or `Tab`     |
| Cancel the edit      | `Esc`               | `Esc`                |
| Set the cell to NULL | `Opt+Cmd+Backspace` | `Alt+Ctrl+Backspace` |

NULL and an empty string are different values. Clearing the text saves an empty
string, and the empty box reads `empty string`. To store NULL, press the
**NULL** button in the editor or the shortcut above; the box then reads a dimmed
`NULL`. Typing, or pressing **NULL** again, turns NULL off.

### SQLite Undo

Available while previewing a SQLite database with **Enable editing** on, after
the tab changed a cell, inserted a row, or deleted one.

| Action               | macOS   | Windows/Linux |
| -------------------- | ------- | ------------- |
| Undo the last change | `Cmd+Z` | `Ctrl+Z`      |

The shortcut works when the focus is not in a text field; inside the cell
editor, the filter, or the SQL editor, `Cmd+Z` undoes typing as usual. The
**Undo** button beside **Lock** does the same. Undo goes back one change only,
and is refused if the row changed since (another tab, another program, or a
trigger). A change whose triggers or foreign-key actions changed other rows
reads **cannot undo**; the backup saved before the first change has the file as
it was.

## Staged Images Organizer

Opened with the expand button (⤢) beside the staged-image strip, with two or
more images attached. See
[Staged Images](./general-usage#the-staged-images-organizer).

| Action              | macOS      | Windows/Linux |
| ------------------- | ---------- | ------------- |
| Zoom thumbnails in  | `+` or `=` | `+` or `=`    |
| Zoom thumbnails out | `-` or `_` | `-` or `_`    |
| Reset zoom to 100%  | `0`        | `0`           |
| Close               | `Esc`      | `Esc`         |

The zoom keys are bare, like the ones in [File Preview](#file-preview), so the
app-wide `Cmd+=` / `Cmd+-` in [Font Zoom](#font-zoom) keeps working while the
organizer is open. They stop firing while the lightbox or the annotator is open
on top of it.

## Image Lightbox

Opened by clicking an image thumbnail in a chat, the message box, or an Auto Run
document.

| Action                | macOS        | Windows/Linux |
| --------------------- | ------------ | ------------- |
| Zoom in               | `+` or `=`   | `+` or `=`    |
| Zoom out              | `-` or `_`   | `-` or `_`    |
| Fit to window         | `0`          | `0`           |
| Previous / next image | `Left/Right` | `Left/Right`  |
| Close                 | `Esc`        | `Esc`         |

Pinch or scroll zooms toward the pointer, and dragging pans once the image is
zoomed. The buttons under the image do the same.

## Usage Dashboard

These keys move between the dashboard's tabs while it is open. See
[Keyboard Navigation](./usage-dashboard#keyboard-navigation) for the keys that
move between sections inside a tab. The **Models** tab adds no keys of its own.

| Action       | macOS         | Windows/Linux  |
| ------------ | ------------- | -------------- |
| Previous tab | `Cmd+Shift+[` | `Ctrl+Shift+[` |
| Next tab     | `Cmd+Shift+]` | `Ctrl+Shift+]` |

The Agents and Groups tabs draw one tile per agent or group. The tile size is
yours to set, and it is remembered across restarts. See
[Usage Dashboard](./usage-dashboard).

| Action                   | macOS      | Windows/Linux |
| ------------------------ | ---------- | ------------- |
| Bigger tiles             | `+` or `=` | `+` or `=`    |
| Smaller tiles            | `-` or `_` | `-` or `_`    |
| Back to the default size | `0`        | `0`           |

The two tabs keep separate sizes, so widening the agent tiles leaves the group
tiles alone. The buttons beside the sort pills do the same thing.

Like the other bare zoom keys in this document, they leave `Cmd+=` / `Cmd+-`
alone, and they stop firing while an agent or group detail view is open on top
of the grid.

## Memories Viewer

The file list is focused when the viewer opens, so these work right away. See
[Memories](./memories) for the full walkthrough.

| Action                     | macOS                | Windows/Linux        |
| -------------------------- | -------------------- | -------------------- |
| Previous / next memory     | `Up/Down Arrow`      | `Up/Down Arrow`      |
| Delete the selected memory | `Backspace` or `Del` | `Backspace` or `Del` |
| Jump to the filter box     | `/` or `Cmd+F`       | `/` or `Ctrl+F`      |
| Toggle Preview / Edit      | `Cmd+E`              | `Ctrl+E`             |
| Step back out              | `Esc`                | `Esc`                |

`/` only jumps to the filter when you are not already typing, so a slash typed
into a memory stays a slash. `Cmd+F` works from anywhere, including the editor.

`Esc` climbs back out one rung at a time rather than closing straight away:
from the filter box it returns you to the list **keeping your query**, so you
can filter and then arrow through the hits; pressing it again clears the
filter, and once more closes the viewer.

## Git Log

Open it with `Cmd+Shift+G` (`Ctrl+Shift+G`). The viewer has two views, List and
Graph, and remembers which one you left it on.

| Action                         | macOS                      | Windows/Linux        |
| ------------------------------ | -------------------------- | -------------------- |
| Search the log                 | `Cmd+F` or `/`             | `Ctrl+F` or `/`      |
| Previous / next view           | `Cmd+Shift+[` / `]`        | `Ctrl+Shift+[` / `]` |
| Previous / next commit         | `Up/Down Arrow` or `j`/`k` | same                 |
| Jump a page of commits         | `PageUp` / `PageDown`      | same                 |
| Newest / oldest commit         | `Home` / `End`             | same                 |
| Previous / next branch (Graph) | `Left/Right Arrow`         | same                 |
| Clear the search / close       | `Esc`                      | `Esc`                |

The search box narrows both views at once. It matches the commit hash (full or
short), the message, the author, a branch or tag name, and the date, and several
words are ANDed, so `fix usage` finds `fix(usage): ...`. `Up`/`Down` and the page
keys keep stepping the commits while you are still typing, so you can filter and
walk the hits without leaving the box; `j`/`k` stay letters there. `Esc` clears
the query first and only closes the viewer once the box is empty.

Graph view is FILTERED, not just highlighted: the commits that do not match are
contracted out of the graph and the survivors reconnect to their nearest matching
ancestor, so the branch lines still show which of the remaining commits came
after which.

In Graph view each axis answers one question, and both read off what is drawn.
`Up`/`Down` follow the branch line the selected commit sits on, skipping commits
drawn beside it on other branches, and stop at that branch's newest and oldest
commit. `Left`/`Right` are the only keys that cross branches: they move to the
line drawn immediately left or right, landing at the height you were already at,
so the selection slides sideways instead of jumping to another branch's tip.
`Home`/`End` and the page keys also stay on the current branch. Clicking a commit
message selects it, the same as clicking its dot. The graph is built from every
branch, so all of this reaches commits the List view does not hold.

## Settings Search

Type in the search box at the top of Settings to find a setting on any tab. The
results are a filtered view of Settings: each matching section appears once,
already open, and shows only the controls that match, so you change a setting
right where you found it. **Show all** at the bottom of a section shows the rest
of it. A match with nothing to change in place, such as the theme picker, is a
row that opens its tab.

Search matches inside words from three characters on. A shorter query, such as
`gh` or `ai`, matches only a whole word in a setting's name or keywords.

| Action                                | macOS        | Windows/Linux |
| ------------------------------------- | ------------ | ------------- |
| Focus the search box                  | `Cmd+F`      | `Ctrl+F`      |
| Move from the search box into results | `Down Arrow` | `Down Arrow`  |
| Move between controls                 | `Tab`        | `Tab`         |
| Go to the top result on its tab       | `Enter`      | `Enter`       |
| Back to the search box (from a row)   | `Esc`        | `Esc`         |
| Clear the search                      | `Esc`        | `Esc`         |

`Enter` in the search box goes to the top result's tab. Each section's header
has a button that opens that section on its tab. Inside a section, `Esc` is
left to the section's own controls.

## Settings Tabs and the Models Library

These work while Settings is open. Neither has an entry in **Settings ->
Shortcuts**, so neither can be rebound.

| Action                                        | macOS               | Windows/Linux        |
| --------------------------------------------- | ------------------- | -------------------- |
| Previous / next sidebar row                   | `Cmd+Shift+[` / `]` | `Ctrl+Shift+[` / `]` |
| Previous / next Library section (Models only) | `Cmd+[` / `]`       | `Ctrl+[` / `]`       |

`Cmd+Shift+[` / `]` walk every row in the Settings sidebar, panels included.
Stepping down into **Models** lands on its Overview first, then **Library**,
**Sources**, **System One**, **System Two**, and **Gateway**; stepping up lands
on **Gateway**. `Cmd+[` / `]` step through the Library sections (**Engines**,
**Agent Models**, **Housekeeping**, **Speech**, **Search & Safety**,
**Custom**) and wrap at the ends. They work only on **Settings -> Models ->
Library**, and not while the Settings search is open. The Models tab has no
chord of its own: open it with **Open Models Settings** in Quick Actions
(`Cmd+K`), or `maestro-cli open settings --tab models`. See
[Local Models](./local-models#models). [System One](./local-models#system-one)
has no shortcut either: step to its panel with `Cmd+Shift+[` / `]`, or open it
with `maestro-cli open settings --tab models --sub-tab system-one`.

## Agent Settings Tabs

These work while a tabbed agent form is open: **Edit Agent**, **Create New
Agent**, **Group Settings**, and the moderator's **Customize** form in a new
group chat. None has an entry in **Settings -> Shortcuts**, so none can be
rebound.

| Action                                | macOS               | Windows/Linux        |
| ------------------------------------- | ------------------- | -------------------- |
| Previous / next tab                   | `Cmd+Shift+[` / `]` | `Ctrl+Shift+[` / `]` |
| Previous / next tab (Edit Agent only) | `Cmd+[` / `]`       | `Ctrl+[` / `]`       |

Both chords wrap at the ends. See
[Editing Agents](./general-usage#editing-agents), [Group Settings](./features#groups),
and [Group Chat](./group-chat). From the command line, `maestro-cli show agent`
and `maestro-cli update-agent` read and write the same fields.

## Maestro Prompts (Settings)

Settings -> Maestro Prompts edits the system prompts Maestro sends to agents.
The prompt list is focused when the tab opens, so these work right away.

| Action                 | macOS           | Windows/Linux   |
| ---------------------- | --------------- | --------------- |
| Previous / next prompt | `Up/Down Arrow` | `Up/Down Arrow` |
| Jump to the filter box | `/`             | `/`             |
| Toggle Preview / Edit  | `Cmd+E`         | `Ctrl+E`        |
| Step back out          | `Esc`           | `Esc`           |

The filter searches each prompt's name, description, and body, so you can find
a prompt by a phrase you remember from inside it. `/` only jumps to the filter
when you are not already typing, so a slash typed into a prompt stays a slash.
`Cmd+F` is not rebound here: it stays on the Settings search box.

Preview renders the prompt as markdown **with its template variables resolved**
against the active agent, so it shows what the agent actually receives.

`Esc` climbs back out one rung at a time: it dismisses the template-variable
popup, then returns you from the filter box to the list **keeping your query**,
then clears the filter, then closes the help panel or the expanded editor, and
only then closes Settings.

## Agent Sessions Browser

Opened with `Cmd+Shift+L`. The list view walks sessions; the detail view adds a
one-key resume.

| Action                           | macOS             | Windows/Linux      |
| -------------------------------- | ----------------- | ------------------ |
| Previous / next session (list)   | `Up/Down`         | `Up/Down`          |
| Open the selected session (list) | `Enter`           | `Enter`            |
| Search sessions (list)           | `Cmd+F`           | `Ctrl+F`           |
| Rename the session in focus      | `Cmd+E`           | `Ctrl+E`           |
| Resume the open session (detail) | `Cmd+R` / `Enter` | `Ctrl+R` / `Enter` |
| Back to the list / close         | `Esc`             | `Esc`              |

`Cmd+E` renames the highlighted row in the list, or the session you are viewing
in the detail pane. `Esc` while renaming exits the name field and leaves the
browser where it was; press it again to go back or close.

`Cmd+R` is off while you are renaming a session, so it cannot discard a name
you are half-way through typing.

## Document Graph

| Action                             | Key                      |
| ---------------------------------- | ------------------------ |
| Navigate to connected nodes        | `Arrow Keys`             |
| Preview document in-graph          | `Enter`                  |
| Back / forward in the preview      | `Cmd+Left` / `Cmd+Right` |
| Open URL (external link)           | `Enter`                  |
| Re-center the graph on a node      | `Space`                  |
| Open document in File Preview      | `O`                      |
| Focus the search box               | `Cmd+F`                  |
| Cycle layout                       | `L`                      |
| Widen neighbor depth               | `D`                      |
| Cycle preview length               | `P`                      |
| Fit the whole graph on screen      | `F`                      |
| Switch scroll between zoom and pan | `S`                      |
| Snapshot the graph                 | `C`                      |
| Increase / decrease node spacing   | `+` / `-`                |
| Close the preview, then the graph  | `Esc`                    |

`P` walks the node preview length through Off, 50, 100, 200, 350, and 500
characters. At **Off** each document is drawn as a filename pill with no body
box, which is the densest way to read the shape of a large graph.

`L` walks the six layouts: **Mind Map** (tree columns), **Radial** (concentric
rings), **Hierarchical** (top-down rows), **Force** (physics simulation),
**Lobes** (documents grouped by which other documents they link to), and
**Timeline** (one column per day, oldest on the left, captioned with the date).

`F` re-frames the whole graph in the window. The graph also fits itself when it
opens and whenever the layout or preview length changes.

`S` switches what the scroll wheel does. In **Zoom** (the default) the wheel
zooms toward the cursor and `Shift`+scroll pans; in **Pan** the wheel pans in
both directions and `Shift`+scroll zooms. Pan is what you want once the framing
is right and you are reading across a wide graph, where every scroll otherwise
changes the zoom you just set. The mode is also a toolbar pill and an inline
toggle in the Help panel, and it is remembered between visits.

`C` opens the screenshot chooser: copy the graph to the clipboard, or write
it to disk as a PNG. The shot is the graph area exactly as it is painted, so
frame it first.

## Delegation Graph

The [Delegation Graph](./agent-delegation#the-delegation-graph) has no chord to
open it by default. Give **Delegation Graph** one in **Settings** →
**Shortcuts**, or open it from the menu, the command palette, or
`maestro-cli open delegation-graph`. Inside the graph:

| Action                                      | Key                |
| ------------------------------------------- | ------------------ |
| Switch between View and Edit                | `Cmd+E` / `Ctrl+E` |
| Cycle layout                                | `L`                |
| Fit the whole graph on screen               | `F`                |
| Switch scroll between zoom and pan          | `S`                |
| Increase / decrease node spacing            | `+` / `-`          |
| Select the next agent (View)                | `Arrow Keys`       |
| Open the selected agent's Peers tab         | `O`                |
| Show the selected agent's connected cluster | `Space`            |
| Close the graph                             | `Esc`              |

The keys do nothing while you type in a field, while the layout menu or a
confirmation is open, or while the edge editor waits for you. No key deletes
an edge or an agent, in either mode.

## Customizing Shortcuts

Most shortcuts can be remapped to fit your workflow:

1. Open **Settings** (`Cmd+,` / `Ctrl+,`) → **Shortcuts** tab
2. Find the action you want to remap. The search box matches on the action name, and names are written so that the obvious word finds the whole family: type `git` for every git action, `tab` for the tab commands, `agent` for the agent ones, `unread`, `font`, `image`, `media`. Related actions share a `Family: Action` name (`Git: Pull`, `Media: Next Track`), which also keeps them together in the list instead of scattered alphabetically. The same names and the same search work in the command palette (`Cmd+K`) and the shortcuts sheet (`Cmd+/`)
3. Click the current key binding (shows the shortcut like `⌘ K` or `Ctrl+K`)
4. Press your desired key combination
5. The new binding is saved immediately

Some actions ship with **no** key assigned and read **Not set** instead of a combination - the media player controls, Open Leaderboard, Sign in Everywhere, and Toggle In-App Toasts are current examples. They are dimmed, but they work exactly like any other row: click and record. Maestro leaves them unbound rather than claiming chords for actions most people reach through Quick Actions.

**Dictate into Text Box** is one of them, for a different reason: it has to work while you are typing in any text box, so any chord Maestro picked would take a key away from typing somewhere. Assign it one that suits your keyboard. Tap the chord to start dictating into the text box that holds the caret and tap it again to stop, or hold it down and speak, then release. It works while a modal is open, and never types into a terminal; with no text box holding the caret it flashes **Nowhere to dictate**. It does nothing until the [Dictation task](./local-models#dictation) has a speech-to-text model or an endpoint assigned. Dictation is not an Encore Feature, so the chord works with A Cappella off.

![Shortcuts Settings](./screenshots/shortcuts-settings.png)

**Tips:**

- Press `Esc` while recording to cancel without changing the shortcut
- To unset a shortcut, click the **×** next to its binding, or press `Backspace` / `Delete` while recording. The action shows **Unassigned** until you bind it again
- Modifier keys alone (Cmd, Ctrl, Alt, Shift) won't register - you need a final key
- Some shortcuts are fixed and cannot be remapped (like `Esc` to close modals)
- A combination that another action already uses is refused, and the recorder tells you which action holds it. Clear that one first if you want the combination

**Finding a shortcut by pressing it:** Both the Shortcuts tab and the Shortcuts Help panel (`Cmd+/` / `Ctrl+/`) have a **By Key** button. Click it and press a combination to see what it is bound to. It keeps listening after each press, so you can run through one key after another to explore what your keyboard already does. Press `Esc` or click away to stop. If nothing is bound to what you pressed, the panel says so by name rather than showing a bare "no results".

### Combinations Maestro Will Not Take

`Cmd+Shift+Arrow` (`Ctrl+Shift+Arrow` on Windows and Linux) belongs to the operating system inside a text field: it extends your selection to the top, bottom, start of the line, or end of the line. Maestro refuses to bind these, because a Maestro binding on one of them wins everywhere in the app, so you would lose select-to-end in every input and get an agent jump instead - which looks exactly like a broken text box.

The recorder refuses these with an explanation. If you had one of them bound in an earlier version, Maestro clears it on the next launch and puts that action back on its default combination, so the action keeps working. You'll find it under its default binding in the Shortcuts tab.

**Resetting shortcuts:** There's currently no "reset to default" button - if you need to restore defaults, you can find the original bindings in this documentation or delete the shortcuts from your settings file.

### Changed Default Bindings

When a default binding has to move to free a combo for a new action, Maestro migrates it for you on the next launch - but only if you were still on the old default. If you had personally rebound that action, your binding is left untouched and you may need to move it yourself.

| Action                    | Was              | Now            | Freed for                             |
| ------------------------- | ---------------- | -------------- | ------------------------------------- |
| Focus Active Tab          | `Opt+Cmd+F`      | `Opt+Cmd+Up`   | Search                                |
| Search (was Recall)       | `Opt+Cmd+A`      | `Opt+Cmd+F`    | One chord for search, after `Cmd+F`   |
| Move Agent to Group       | `Cmd+Shift+M`    | `Opt+Cmd+M`    | Open Memory Viewer                    |
| Auto Run Expanded Preview | `Cmd+Shift+E`    | `Cmd+Shift+3`  | Edit Last Queued Message              |
| Next Unread / Draft Tab   | `Cmd+Shift+Down` | `Opt+Cmd+Down` | Reserved by the OS (select-to-bottom) |

If `Opt+Cmd+F` still focuses the active tab instead of opening Search, you had a custom binding on it: open **Settings** → **Shortcuts**, clear it from **Focus Active Tab**, and the new default takes over.

## Keyboard Mastery

Maestro tracks your keyboard shortcut usage and rewards you for becoming a power user. As you discover and use more shortcuts, you'll level up through 5 mastery levels:

| Level | Title                | Threshold |
| :---: | -------------------- | --------- |
|   0   | **Beginner**         | 0%        |
|   1   | **Student**          | 25%       |
|   2   | **Performer**        | 50%       |
|   3   | **Virtuoso**         | 75%       |
|   4   | **Keyboard Maestro** | 100%      |

**Tracking your progress:**

- Open the **Shortcuts Help** panel (`Cmd+/` / `Ctrl+/`) to see your mastery percentage and current level
- Each shortcut displays a checkmark once you've used it
- A progress bar shows how many shortcuts you've mastered out of the total
- When you reach a new level, you'll see a celebration with confetti

Only shortcuts that have a chord bound count toward mastery. Actions listed as
**Unassigned**, and any shortcut whose keys you clear in **Settings** -> **Shortcuts**,
sit outside the total, so 100% stays reachable. Give an unassigned action a chord and it
joins the count.

![Keyboard Shortcuts Modal](./screenshots/shortcuts-modal.png)

The modal shows all available shortcuts with checkmarks indicating which you've mastered. Use the search bar to find specific shortcuts quickly.

**Why keyboard shortcuts matter:** Using shortcuts keeps you in flow state, reduces context switching, and dramatically speeds up your workflow. Maestro is designed for keyboard-first operation - the less you reach for the mouse, the faster you'll work.

Keyboard Mastery is separate from [Conductor Ranks](./achievements), which track cumulative Auto Run time. Both systems reward you for mastering different aspects of Maestro.
