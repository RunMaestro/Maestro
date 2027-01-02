---
title: General Usage
description: Learn the Maestro UI layout, agent status indicators, file explorer, and output filtering.
icon: grid-2
---

## UI Overview

Maestro features a three-panel layout:

- **Left Panel** - Agent list with grouping, filtering, search, bookmarks, and drag-and-drop organization
- **Main Panel** - Center workspace with two modes per agent:
  - **AI Terminal** - Converse with your AI provider (Claude Code, Codex, or OpenCode). Supports multiple tabs (each tab is a session), `@` file mentions, image attachments, slash commands, and draft auto-save.
  - **Command Terminal** - PTY shell with tab completion for files, branches, tags, and command history.
  - **Views**: Session Explorer, File Preview, Git Diffs, Git Logs
- **Right Panel** - Three tabs: File Explorer, History Viewer, and Auto Run

![Main screen](./screenshots/main-screen.png)

## Did You Know?

**Did You Know?** shows one feature tip when you launch Maestro. It is on by
default in the main desktop window, helping you discover tools and shortcuts
as you work. Launch tips start after you have created an agent and used Maestro
for about an hour, so they stay out of the way while you set up. You can open a
tip yourself at any time. Once you have seen every tip, launch tips continue
from the last one shown.

- **Next** (or `Right Arrow`) browses to another tip. **Back** (or `Left Arrow`)
  returns to earlier cards, stopping at the first card shown this time.
- **Open** (the feature name), when available, opens the feature the tip is
  about. `Enter` does the same. If the feature is an Encore Feature that is
  off, the button says **Turn on** instead. Only a click on that button (or
  `Enter` while the button has focus) turns the feature on, so a stray `Enter`
  never turns on a feature.
- **Read more**, when available, opens the tip's documentation in a Maestro
  browser tab. The card stays up in a docked position so you can read the page
  and keep browsing tips. **Back to tips** restores the normal card view.
- **Show me**, when available, spotlights the real control in the interface so
  you can see where to find it.
- Each tip is a painting in a gilded frame, sized to fit your window. A light
  theme gets an ivory gallery; dark and vibe themes get velvet. Every tip
  ends with something you can say to your agent instead, such as "Snooze this
  tab until Monday morning": your agent can do it for you.
- **Don't show this again** closes the card and turns off tips on launch.

Manage tips in **Settings → General → Discovery**. Turn launch tips back on
there, or choose **Show all tips again** to reset which tips you have seen.

To open a tip whenever you want, press `Cmd+K` / `Ctrl+K` and select
**Did You Know?**, choose **Tips** at the foot of the Left Bar hamburger menu, or run
`maestro-cli open did-you-know`. You can also bind its shortcut in **Settings → Shortcuts**;
it is unassigned by default. See [Keyboard Shortcuts](./keyboard-shortcuts).

## Agent Status Indicators

Each agent shows a color-coded status indicator:

- 🟢 **Green** - Ready and waiting
- 🟡 **Yellow** - Agent is thinking or waiting for user input
- 🔴 **Red** - No connection with agent
- 🟠 **Pulsing Orange** - Attempting to establish connection
- 🔴 **Red Badge** - Unread messages (small red dot overlapping top-right of status indicator, iPhone-style)

## Git Actions

For agents whose working directory is a git repository, the same set of git actions is reachable three ways:

- **Header branch pill** - hover the pill showing the current branch name (clicking works too).
- **Left Bar right-click** - right-click the agent in the agent list and open **Repository**.
- **Command palette** (`Cmd+K` / `Ctrl+K`) - search for the action by name, no mouse required.

| Action                  | What it does                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| **View Git Log**        | Opens the commit history viewer.                                                                              |
| **View Git Diff**       | Opens the working-tree diff. Flashes "No diff to examine" when the tree is clean.                             |
| **Git Pull**            | Runs `git pull` and shows the live command output in a dismissible modal. Badged with how far behind you are. |
| **Git Push**            | Runs `git push` the same way. Badged with how many commits you're ahead.                                      |
| **Change Branch**       | Opens a fuzzy branch picker. Type to filter, Enter to check out.                                              |
| **Create Pull Request** | Opens the PR composer for the current branch (needs the GitHub CLI).                                          |

The header menu also shows the current **branch** and **origin** at the top. Each has a copy button, and clicking the origin opens the repository in your browser. Below the actions it offers **Configure Worktrees**.

The header pill and the command palette act on the agent you're looking at. The right-click menu acts on the agent you right-clicked, so you can pull or check the log of a background agent without switching to it first.

Pull and push stream their output as it happens, so you can watch the transfer and read git's error message if it fails. Dismissing the modal leaves the command running; **Cancel** stops it. When a push fails because the branch has no upstream, the modal offers a one-click **Push and Set Upstream** retry.

### Reviewing a diff

You can review an agent's changes like a pull request. In the diff viewer, click or drag line numbers (or use `Down` / `Up` and `C`) to pin a comment to one or more lines, collect comments across files in the **Review** tray, and send them back to the agent as one review. Each comment names its file and lines and quotes its hunk. See [Reviewing Diffs](./diff-review). The same review works on any file: right-click a line in the File Preview or the file editor and pick **Comment on Line**. See [Reviewing Files](./file-review).

Working-tree changes are shown by the **git status widget** beside the pill (`+` additions, `−` deletions, `~` modified). Hover it for a list of changed files with diff bars, plus shortcuts to the full diff and the log.

## File Explorer and Preview

The **File Explorer** (Right Panel → Files tab) lets you browse project files. Double-click a file (tap it on a touch screen), or focus it and press `Enter`, to open it in the **File Preview** view.

![File viewer](./screenshots/file-viewer.png)

**File Preview features:**

- **Syntax highlighting** for code files
- **Markdown rendering** with toggle between raw/preview (`Cmd+E` / `Ctrl+E`)
- **Heading navigation** in markdown: a Table of Contents overlay (`Cmd+\` / `Ctrl+\`) and a searchable jump list (`#`) - see below
- **Clickable task checkboxes** in rendered markdown - tick a `- [ ]` in the preview and the file is rewritten on disk
- **Callouts** in markdown: a quote that starts with `[!note]`, `[!warning]`, or another GitHub or Obsidian type is drawn as a colored box. Put `-` after the type (`[!note]-`) to start it closed, or `+` to start it open; click its title to fold it. Agent messages draw them too
- **Obsidian notes**: queries, note embeds, and hidden comments, with the [Obsidian Compatibility](./dataview) plugin on
- **Image viewing** for common image formats
- **Audio and video playback** with a speed control that sticks (see below)
- **CSV and TSV tables** with sortable columns and a per-row detail view (see below)
- **JSON and JSONL records** with jq filtering
- **Parquet tables** with a typed query language, on files far larger than memory
- **SQLite databases** with a row grid, schema view, read-only SQL, and optional editing - see **[SQLite Viewer](./sqlite-viewer)**
- **Line numbers** for easy reference
- **Search within file** (`Cmd+F` / `Ctrl+F`)
- **Chat with the document** (`Cmd+Shift+\` / `Ctrl+Shift+\`, or the chat button in the bottom-left of the preview) - see below
- **Built-in code editor** (`Cmd+E` / `Ctrl+E` on any text file): autocomplete, auto-closing brackets and tags, multiple cursors, find and replace, toggle comment and line moves, optional Vim keybindings, and right-click to quote a selection into your message - see **[Editing Files](./file-editor)**

Several formats come with a filtering language built for that format rather than
a plain search box. **[File Formats](./file-formats)** is the full map: what
opens as what, and what you can type at each one.

### Jumping Between Sections in Markdown

A long markdown file is faster to move around by section than by scrolling.
There are two doors onto the same list of headings, and which one you want
depends on whether you are browsing or aiming:

- **Table of Contents** (`Cmd+\` / `Ctrl+\`, or the list button in the
  bottom-right of the preview) opens an outline of the document, indented by
  heading level. Click any heading to jump there; the overlay stays open so you
  can keep moving. `Top` and `Bottom` sit at either end for the whole document.
  The section you are currently reading is highlighted, and the highlight
  follows the document as you scroll, so an open outline always shows where you
  are standing. Click the heading count in the panel header to list fewer
  levels: each click drops the deepest one, and after the top level the full
  list comes back. The `#` marks beside the count show the deepest level listed
  (`####` is H4). Your choice is remembered. Use the outline to see the shape of
  a file you do not know yet.
- **Jump to Heading** (`#`) opens a search box over the same list. Type a few
  characters of a section name, move with `Up`/`Down` (`PgUp`/`PgDn` to skip
  further), and press `Enter` to land there. The matched characters are
  highlighted as you type, and matching is fuzzy - `oec` finds
  "**O**PSWAT **E**quity **C**ase". Use it when you already know the section you
  want and do not want to hunt for it.

Results stay in the order they appear in the document rather than being
re-ranked by how well they matched, so the list keeps reading as a map of the
file no matter what you type.

`#` is a bare keypress, so it works while you are reading and stays out of your
way while you are typing: it does nothing in the find bar, in the markdown
editor, or on a file with no headings. The same command is in the command
palette (`Cmd+K` / `Ctrl+K`) as **Jump to Heading**, which appears only while a
markdown file is open in preview.

### Chatting with a Document

The chat button in the **bottom-left** of the preview (`Cmd+Shift+\` /
`Ctrl+Shift+\`) opens a small chat about the file you are reading, mirroring the
Table of Contents on the other side. The command palette (`Cmd+K` / `Ctrl+K`)
has the same action as **File: Chat with Document** while a file preview is the
active tab. Ask a question and the agent answers in the panel: the agent that
owns the preview, or the agent you are looking at. It is not limited to the
file: it reads whatever else it needs and uses its tools normally. It just
starts from your document rather than from nothing.

The panel sits above the button, which stays visible while the chat is open.
While the panel is closed, a dot on the button shows the chat has messages, and
the dot pulses while the agent is working. The header names the file (hover for
the full path). Press `Escape`, the shortcut again, or the button to close it.
Clicking the document does not close it, so you can scroll and select text with
the chat open. Drag the top or right edge to resize the panel; double-click an
edge to reset it. Its size is remembered, and it grows with the conversation up
to the size of the preview.

Type into the box, or use the microphone beside Send:

- **Type.** `Enter` sends, `Shift+Enter` breaks a line.
- **With A Cappella off**, the microphone dictates into the box with the
  browser's speech recognizer, so you can fix the words before sending. Nothing
  is spoken back. A build with no speech recognizer shows no microphone.
- **With [A Cappella](./voice-mode#talking-to-a-document) on**, the microphone
  starts a voice session about this document and the reply is spoken back.

The microphone works as a hold or as a tap: hold it for one sentence, or tap
once to leave it running and tap again to stop. How long a press must last to
count as a hold is **Tap vs hold** in A Cappella's
[Voice Controls](./voice-mode#the-two-hotkeys) (300 ms by default). Releasing a
hold sends the utterance and keeps the voice session. Closing the panel ends its
document voice session.

All inputs land in the **same conversation**, so you can ask something out loud,
type the follow-up, and read both in the chat. The conversation is an ordinary
AI tab that Maestro keeps out of your tab strip until you want it, which means:

- **It survives a restart.** Come back to the file tomorrow, open the chat, and
  the whole conversation is still there.
- **Each agent has its own chat** about the same file.
- **It writes no History entries.** Open the conversation in a tab to work with
  it like any other.
- **Open in tab** in the panel header reveals the conversation in the tab strip
  and switches to it. It is available once the chat has started.
- **Recent chats** lists every conversation about this file with this agent,
  newest first, and restores the one you pick. Type to search the messages.
  **New chat** keeps the current thread in that list and starts a fresh session
  with your next message. Nothing is deleted.

The first message hands the agent the file's path and asks it to read the file
first. If the agent is busy, your message is queued and shows as queued in the
chat until the agent takes it. The status line under the messages reads
_Ready_, the elapsed time while the agent works, _Waiting for your answer_ or
_Waiting for permission_ when the agent has asked you something, or
_Queued · waiting for the agent_, plus a count of queued messages.

Attach, paste, or drop images into the composer; images sent with no text ask
_What can you tell me about these images?_ **Stop** interrupts this document's
reply and withdraws its queued messages, and leaves the agent's other tabs
alone. The text size control beside the box sets the chat's text size, which is
remembered.

With no agent open, a **No agent to chat with** notice says _Open an agent
before chatting about_ the file, and your draft stays in the box.

The button is offered on any file with text in it. Images (SVG included),
audio and video, Parquet tables, archives, and compiled binaries give the agent
nothing to read, so they do not offer it.

Document chat works the same in the [web interface](./remote-control), except
for voice: A Cappella stays in the desktop app.

From the command line, `maestro-cli open-file <path>` opens the file preview,
and `maestro-cli voice start --document <path> --agent <id>` starts a voice
session about the file (see [Talking to a document](./voice-mode#talking-to-a-document)).
There is no `maestro-cli` verb yet that opens the chat panel or sends a typed
message to it.

### CSV and TSV Tables

`.csv` and `.tsv` files render as a real table instead of raw text. Click any
column header to sort by it (click again to reverse, a third time to clear), and
`Cmd+F` / `Ctrl+F` filters the table down to matching rows with the hits
highlighted.

Wide rows get cut off at the edge of the screen, which is the wrong shape for
reading one record closely. **Double-click a row** to flip it into a vertical
view: a modal listing every column as a field/value pair, one per line. Long and
multi-line values wrap and keep their line breaks instead of being truncated,
and each value has a copy button on hover.

Inside that view:

- **Left and Right arrows**, or the chevrons in the header, step through rows
  without closing the modal. Navigation follows whatever the table is currently
  showing, so it respects your active sort and search.
- **Up and Down arrows** scroll the field list, with `PageUp` / `PageDown` for
  whole screens and `Home` / `End` to jump to the top or bottom. Handy when a
  row has more fields than fit at once.
- `/` jumps to the **filter box**, which narrows to fields whose name or value
  matches what you type. `Enter` hands focus back to the field list so the
  arrows resume stepping through rows.
- Drag any edge or corner to resize. The size is remembered for next time.
- `Esc` closes the row view and leaves the file open.

The field list takes focus the moment the view opens, so every one of those
keys works without clicking first.

### Audio and Video Playback

Audio and video files never open as a tab. Open one (double-click it in the
Files pane, click a media link in a transcript, or pick it in Fuzzy File Search)
and it plays in the [Media Player](./media-player): one floating player with a
play queue, a saved position per file, and a playback speed that persists.
Playback continues when you switch tabs or agents.

In the desktop app the player is its own window that floats over every app. In a
browser attached through [Remote Control](./remote-control) it floats inside the
Maestro page. Supported formats are the ones Chromium can decode: `mp3`, `wav`,
`m4a`, `aac`, `flac`, `ogg`, `oga`, `opus`, `weba` for audio, and `mp4`, `m4v`,
`webm`, `mov`, `ogv` for video. Other files (`mkv`, `avi`) get the normal
"Open in Default App" preview.

See [Media Player](./media-player) for the controls, the queue, minimizing to
the Left Bar, and keyboard shortcuts.

### Compressing a Folder

Right-click any folder in the Files tab and choose **Compress**. Maestro zips the
folder into a `.zip` that lands beside it in the parent directory, named after
the folder itself. Unzipping gives you back the folder, not its loose contents
sprayed into the current directory.

If `name.zip` already exists, the next free name is used - `name-1.zip`, then
`name-2.zip`, and so on. Compressing the same folder twice never overwrites the
archive you made the first time. A toast tells you the name of the file that was
actually written, and the file tree refreshes so you can see it right away.

This works on remote agents too. The remote host needs the `zip` command
installed; without it, Maestro says so rather than failing quietly.

### Browsing Additional Directories

When an agent has [Additional Directories](#creating-agents), a **⋯** button appears beside the path at the top of the Files tab. Click it to open the **Browse directory** menu. It lists the working directory first, then each Additional Directory, with **Read** and **Write** columns that show the agent's access.

Pick a directory and the Files tab lists it. A strip under the path shows "Additional directory" and the access (read-only, write-only, or read-write). Click **Main** in the strip to show the working directory again.

This changes only what the Files tab shows. The agent still runs in its working directory. Chat file links, `@` mentions, tab completion, and Auto Run links still use the working directory. Git change markers are hidden while you browse an Additional Directory. If you remove the grant, the Files tab goes back to the working directory.

From the command line, `maestro-cli files-root` shows the current directory and the choices, `maestro-cli files-root <directory>` switches, and `maestro-cli files-root --main` goes back. See [CLI: Choose the Files Panel Directory](./cli#choose-the-files-panel-directory).

### File Counts in the Footer

The footer of the Files tab shows how many files and folders the tree holds and their total size. Counts use a short form (for example `222.4K`). Hover a count to see the exact number. On an SSH remote, Maestro counts the whole tree on the remote, with no cap.

### File Icon Themes

The Files pane draws each file and folder with one of two icon sets, chosen in
**Settings > Display > Files Pane Icon Theme**:

- **Rich** (the default) uses Material Icon Theme style SVGs: colorful,
  language-specific icons for 70+ file types plus folder categories such as
  tests, docs, assets, and config.
- **Flat** uses Maestro's simpler monochrome icons, which read as less busy on a
  large tree.

The choice applies to every agent's Files pane and takes effect right away.

### Tree Lines

By default the Files pane draws a plain vertical guide line for each level of
indentation. **Settings > Display > Files Pane Tree Lines > Show branch
connectors** switches to a classic tree instead: every row hangs off its
folder's guide line with an elbow, and a folder's guide stops at its last item
rather than running the full height of the row.

Connectors help most in deep trees where several levels hold similarly named
files, because each row visibly points back at the folder that contains it. They
are off by default because the plain guides read as quieter on a wide, shallow
project.

### File Explorer Keyboard Shortcuts

With the Files tab focused, navigate the file list without touching the mouse:

| Shortcut                    | Action                                                                             |
| --------------------------- | ---------------------------------------------------------------------------------- |
| `Up` / `Down`               | Move the focused file up or down by one                                            |
| `Option+Up` / `Option+Down` | Jump ten files at a time (page up / page down)                                     |
| `Shift+Up` / `Shift+Down`   | **Peek scroll** - slide the file list up or down without changing the focused file |
| `Cmd+Up` / `Cmd+Down`       | Jump to the top or bottom of the list (`Ctrl+Up` / `Ctrl+Down` on Windows/Linux)   |
| `Left` / `Right`            | Collapse / expand the focused folder (`Left` on a file jumps to its parent folder) |
| `Enter`                     | Open the focused file (or toggle the folder if a folder is focused)                |

Use `Shift+Up` / `Shift+Down` when you want to glance further down the tree without losing your place - the focused file stays put while the viewport slides.

### Breadcrumb Navigation

When you open a file, a **breadcrumb trail** appears showing your navigation history. Click any breadcrumb to jump back to a previously viewed file. This makes it easy to compare files or return to where you were.

### File Editing

Files can be edited directly in the preview. Press `Cmd+S` / `Ctrl+S` to save changes. If you navigate away or close the preview with unsaved changes, a confirmation dialog will ask whether to discard them.

In the markdown editor, fenced code blocks are syntax-highlighted with the same grammars the editor uses for whole files (TypeScript, Python, shell, and the rest), so a code sample in a note reads the same as the file it came from.

### Drag and Drop Files Into the Tree

Drag files or folders from your OS file manager (Finder on macOS, Explorer on Windows, your file manager on Linux) straight into the **Files tab** to copy them into the project:

- **Drop onto a folder row** to copy the items inside that folder. The folder highlights as you hover it.
- **Drop on empty space or a file row** to copy into the project root. The panel border highlights to show the root is the target.
- **Folders are copied recursively**, with all of their contents.
- If a name already exists at the destination, a prompt lets you **Overwrite**, **Auto-rename** (adds a numeric suffix), or **Skip** the conflicting items.

Where you drop decides what happens:

| Drop target                                      | Result                                                                                              |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| **Main panel** (the AI conversation)             | Attaches the file to your message - images become thumbnails, anything else becomes an `@reference` |
| **Files tab**                                    | Copies the file or folder into the tree, at the folder or root you dropped on                       |
| **Left bar**, or the **History / Auto Run** tabs | Nothing - those regions ignore dropped files                                                        |

<Note>
In desktop Maestro, dropping a document into the chat of an SSH-linked station offers **Attach temporarily** or **Copy to project**. Temporary files live in the station's system temporary directory and may be cleared by its normal cleanup. Project copies go into the agent's project root and preserve any existing file with the same name. Successful uploads add a reference to the original draft. Each drop accepts up to ten files of 25 MiB each.

Dropping into the Files tab of an SSH-backed agent copies directly to the selected remote folder. Zero-SSH stations do not offer these uploads.
</Note>

### Drag Files Out of Maestro

Hold **Option** (**Alt** on Windows and Linux) while dragging a row out of the **Files tab** to hand the real file to anything that accepts a file drop: your Desktop, Finder or Explorer, a Mail or iMessage message, a browser upload field.

- **Select several rows first** to drag the whole group out at once.
- **Folders drag out too**, with all of their contents.
- The original stays in the project. Dragging out copies, it never moves or removes anything.

A hint appears at the bottom of the panel as soon as you start dragging, to remind you which key to hold.

Hold the key **before** you begin the drag. A plain drag is reserved for Maestro's own targets, so the app has to decide which kind of drag it is the moment you start one, and pressing Option partway through has no effect. If that happens the hint tells you so: drop the file, then drag again with the key already held.

Where a plain drag lands still decides what happens inside the app:

| Drag                               | Result                                                        |
| ---------------------------------- | ------------------------------------------------------------- |
| **Plain drag** onto a folder row   | Moves the file to that folder inside the project              |
| **Plain drag** onto the main panel | Attaches the file to your message, or inserts an `@reference` |
| **Option-drag** anywhere outside   | Copies the real file out to the app or folder you drop on     |

<Note>
For agents running on an SSH remote, drag-out covers files but not folders, and the first Option-drag of a file downloads it before it can leave the app. Maestro flashes "drag again" when the file is ready, and the second drag carries it. This is deliberate, so a half-downloaded file is never handed to another app.
</Note>

### Publish as GitHub Gist

Share files directly as GitHub Gists from the File Preview:

**Prerequisites:**

- [GitHub CLI](https://cli.github.com/) (`gh`) must be installed
- You must be authenticated (`gh auth login`)

**To publish a file:**

1. Open a file in File Preview
2. Click the **Share icon** (↗) in the header toolbar, or
3. Use `Cmd+K` / `Ctrl+K` → "Publish Document as GitHub Gist"

**Visibility options:**

| Option                       | Description                                                                |
| ---------------------------- | -------------------------------------------------------------------------- |
| **Publish Secret** (default) | Creates an unlisted gist - not searchable, only accessible via direct link |
| **Publish Public**           | Creates a public gist - visible on your profile and searchable             |

The confirmation modal focuses "Publish Secret" by default, so you can press `Enter` to quickly publish. Press `Esc` to cancel.

**After publishing:**

- The gist URL is automatically copied to your clipboard
- A toast notification appears with a link to open the gist in your browser

<Note>
The share button only appears when viewing files (not in edit mode) and when GitHub CLI is available and authenticated.
</Note>

### @ Mentions

Reference files in your AI prompts using `@` mentions:

1. Type `@` followed by a filename
2. Select from the autocomplete dropdown
3. The file path is inserted, giving the AI context about that file

The same `@` picker can also reference **other agents**. Alongside files, it has an **Agents** section - pick one to [consult it inline](./cross-agent-mentions) and stream its reply back into your chat. Maestro tells files and agents apart by shape: a path-like `@src/app.ts` is a file, while a bare `@codex` is an agent.

## Command Mode (`!`)

Press `!` in an empty chat composer and it turns into a command line: what you type next runs as a shell command in the agent's working directory instead of being sent to the agent. It is a way to check something without leaving the chat.

The `!` is a gesture, not part of the command - it disappears the moment it switches modes, and you just type the command:

```
$ git status
```

You will know you are in command mode: a `$` appears at the left of the input, the text switches to the fixed-width font your terminals use, and a **COMMAND MODE** strip above it names the directory the command will run in. The font follows the command all the way through - what you type, what the AI proposes, and the output on the card are all set the way a terminal sets them, so paths and columns line up.

**Getting back to the agent:** press `Esc` on an empty command line (or `Backspace`, same thing). The composer keeps focus, so you can carry straight on typing your message. Command mode sticks around between commands, so you can run several in a row without retyping `!`, and you leave deliberately when you are done.

`!` is a rung, not a toggle. Press it again on an empty command line and you climb to [AI Command Mode](#ai-command-mode), where you describe what you want instead of typing the command yourself. `Esc` steps back down one rung at a time, so AI Command Mode returns you to command mode and command mode returns you to the agent.

**How it behaves:**

- **The agent is bypassed entirely.** It is never spawned, never written to, and never sees the command or its output. Nothing you run this way enters the agent's context - if you want the agent to see the result, copy it into a message.
- **It runs immediately, even while the agent is working.** Command mode does not queue and does not interrupt the turn in progress, so you can check `git log` while the agent is mid-edit.
- **It runs in the agent's working directory** (on the agent's SSH remote, if it has one, or on the host of a [hosted agent](./federation#shell-commands-on-a-hosted-agent), where it goes on when this computer sleeps). Each command is independent - there is no persistent shell, so `cd src` on its own does nothing. Chain instead: `cd src && ls`.
- **Every command gets its own card**, never merged into the surrounding conversation. The card shows the command, where it ran, and a live spinner while it works; when it finishes, the exit code and how long it took.
- **The transcript jumps to the card**, even if you had scrolled up to read history. You pressed Enter to see this output, so it is not left offscreen behind the unread badge. Scroll up while it is still running and it stops following, the same as anywhere else.
- **A finished card can be deleted.** Its header has a trash icon with the same inline **Delete?** confirmation your own messages use. Only the card goes; the agent never saw the command, so there is nothing on its side to remove. The icon is hidden while the command is still running - press **Stop** first, otherwise the output would keep streaming into a card that no longer exists.
- **Colour is preserved.** Output keeps the colours the command produced (`git status`, `eza`, `rg`), rendered properly rather than shown as raw escape codes. The copy button gives you clean, uncoloured text.
- **The draft survives a tab switch**, mode and all. Leave a half-typed command, go read another tab, come back, and it is still a command.
- **Agents and scripts can use it too.** `maestro-cli dispatch <agent-id> --shell "git status"` runs a command in the chat as the same card, and `maestro-cli shell read` reads the output back. See [Run a Shell Command in an AI Chat](./cli#run-a-shell-command-in-an-ai-chat-dispatch---shell).

### Running a Command from an Agent's Reply

When an agent answers with a shell code block (`bash`, `sh`, `zsh`, `console`), the block gets a **Run** button beside its copy button. Clicking it runs the command exactly as if you had typed it after `!`: same card, same working directory, same recall history. **Alt-click** puts the command in the composer in command mode instead, so you can edit it before pressing Enter. Hover the button to see the full command line, which matters when a long line scrolls off the side of the block.

For a command that expects input, click the terminal icon beside **Run** in the desktop app. The command runs once in a new terminal tab. Answer prompts such as sudo's hidden password prompt or an installer's confirmation directly in that terminal. The tab stays open after the command exits so you can read the output. On Windows, choose PowerShell or WSL for multiline blocks.

A block written as a terminal session (`$ npm test` followed by its output) runs only the `$` lines, so the sample output is never executed. Blocks in your own messages, and blocks in other languages, have no Run button.

### Tab Completion in Command Mode

Command mode gets the same `Tab` completion the [Command Terminal](#command-terminal) has, so you are not typing paths from memory:

| Press `Tab` after... | You get                                                      |
| -------------------- | ------------------------------------------------------------ |
| nothing              | The commands you have run before in this agent               |
| `cat pack`           | Matching files - `cat package.json`                          |
| `ls sr`              | Matching directories, with a trailing slash - `ls src/`      |
| `cat src/comp`       | Files inside that directory, one level at a time             |
| `git checkout ma`    | Matching git branches - `git checkout main` (git repos only) |
| `git checkout v2`    | Matching git tags (git repos only)                           |

One match completes in place. Several open a picker: `↑` / `↓` to move, `Enter` to accept, `Esc` to dismiss. In a git repo, `Tab` inside the picker cycles the category filter (All, History, Branches, Tags, Files) and `Shift+Tab` cycles back.

Completion resolves from the **agent's working directory**, which is where the command will actually run. This is deliberately not the Command Terminal's directory - `cd`-ing in a terminal tab does not move where your commands run, so it must not move where completion looks either.

Chat affordances stand down in command mode, because a shell line means different things by the same characters:

- **`@` file mentions** - an `@` here is an `scp` target or an email in a commit message, not a file reference for the agent.
- **Slash commands** - a leading `/` here is an absolute path (`/usr/bin/env`), not `/history`.
- **Image attachments** - pasting or dropping an image is ignored, and the attach button is hidden. A shell command has nothing to do with an image, and the agent (which is the thing that reads them) never sees this input.

**Stopping a command:** a running command's card has a **Stop** button. Reach for it if you start something long or something that waits for input.

<Note>
Command mode has no keyboard - nothing is connected to the command's stdin. Programs that prompt for input (`sudo`, an editor opened by `git commit`, an interactive installer) will hang until you press **Stop**. Run those in a [Command Terminal](#command-terminal) tab instead.
</Note>

Very large output is capped so a runaway command cannot bloat your transcript; the card says so when it truncates.

**Sending a message that starts with `!`:** typing `!` first only enters command mode when the composer is empty, so a bang inside a sentence is safe. To start a message with one, prefix it with a backslash: `\!important` reaches the agent as `!important`.

Command mode is AI-chat only. In a terminal tab or the legacy terminal mode you are already at a shell, so `!` is an ordinary character.

### AI Command Mode

Press `!` a second time, on an empty command line, and the composer climbs one more rung. The strip above it now reads **AI Command**, the `$` and the fixed-width font go away (you are writing a sentence again, not a command line), and what you type is a plain-English description of what you want done:

```
delete every node_modules folder under this project
```

Press `Enter` and Maestro asks **this tab's own model**, at the model and effort the tab is set to, for a single command line. Nothing runs yet. The answer appears as a card above the composer showing the command it proposes, with **Run** and **Cancel**:

| Key       | Does                                                         |
| --------- | ------------------------------------------------------------ |
| `Y`       | Runs the command                                             |
| `N`       | Declines it                                                  |
| `←` / `→` | Moves between **Run** and **Cancel**                         |
| `Enter`   | Takes whichever is selected (**Run** is selected by default) |
| `Esc`     | Declines it                                                  |

Declining hands your original request back to the composer so you can reword it and ask again, which is nearly always what you want - a wrong answer usually means a vague question. The card owns the keyboard until you answer it, so `Enter` can never run something you have not looked at.

A command you accept runs through exactly the same path as one you typed yourself: same working directory, same SSH remote, same card in the transcript, and it joins your `↑` recall history the same way. The one thing it keeps is what you asked for, shown above the command on its card - so a transcript you read back weeks later says why those flags were there, not just what ran.

That request travels with the command. When you ask for a follow-up, the model sees both the earlier ask and the command it produced, so "actually just give me a count" is refined against what you originally wanted rather than reverse-engineered from the flags.

**How the suggestion is made:**

- **The model only names the command; it never runs anything.** The request is answered with tools disabled and in read-only mode, so a task-shaped request ("clean up the build output") comes back as a command to look at rather than as work already done.
- **It is the tab's own provider by default**, billed and configured like any other turn on that tab. The mode strip shows the model and effort it will use.
- **You can move it to a local model or your own endpoint.** Assign the **AI command mode** task under **Settings → Models → System Two** (see [Local Models](./local-models#the-tasks)), or run `maestro-cli models assign ai-command <source>`. The mode strip then names that model instead, and the proposal adds one line saying what the command does. If the assigned model cannot run, the request fails with the reason. It does not fall back to the tab's provider. **Off** switches AI Command Mode off: a request is refused and tells you where the setting is.
- **The agent's conversation is untouched.** The request and the suggestion never enter the agent's context, the same as any other command-mode activity.
- **The prompt is yours to change.** It is a core prompt (`ai-command`, or the shorter `ai-command-local` when a local model or endpoint is assigned), editable under **Settings → Maestro Prompts → Commands**, like every other Maestro prompt. See [Prompt Customization](/prompt-customization).

There is no rung above AI Command Mode, so a `!` typed here is an ordinary character - your request is prose, and prose contains bangs.

## Prompt Composer

For complex prompts that need more editing space, use the **Prompt Composer** - a fullscreen editing modal.

**To open the Prompt Composer:**

- Press `Cmd+Shift+P` / `Ctrl+Shift+P`, or
- Click the **pencil icon** (✏️) in the bottom-left corner of the AI input box

![Prompt Composer Button](./screenshots/prompt-composer-button.png)

The Prompt Composer provides:

- **Full-screen editing space** for complex, multi-paragraph prompts
- **Character and token count** displayed in the footer
- **All input controls** - History toggle, Read-only mode, Thinking toggle, and send shortcut indicator
- **Image attachment support** via the image icon in the footer

![Prompt Composer](./screenshots/prompt-composer.png)

When you're done editing, click **Send** or press the displayed shortcut to send your message. The composer closes automatically and your prompt is sent to the AI.

## Message Queue

You never have to wait for an agent to finish before lining up your next thought. Any message (or slash command) you send while an agent is busy is added to the agent's **queue** instead of being dropped, and dispatched automatically, in order, the moment the agent becomes ready. A **QUEUED (n)** separator appears in the transcript listing everything waiting to go.

The queue belongs to the agent, not to the tab, so concurrency follows these rules. They are the same for a local agent and for one on an SSH remote:

| You send...                                         | It runs now when...                                         | Otherwise it waits for... |
| --------------------------------------------------- | ----------------------------------------------------------- | ------------------------- |
| A message in write mode (the default)               | No tab of the agent is working, or only read-only turns are | The agent's working tabs  |
| A message in read-only mode                         | Its own tab is idle                                         | Its own tab               |
| A [Force Send](#force-send) or Forced Parallel Send | Its own tab is idle                                         | Its own tab               |

So two tabs of one agent can be working at the same time: a read-only or force-sent turn runs beside another tab's turn, and a message on a tab that is already working always waits for that tab. Those rules assume nothing is queued ahead of the message. A read-only message behind runnable queued work waits its turn, even when its own tab is idle. A message whose tab is held by a consult reply or a retry countdown also waits until that hold clears. While an Auto Run is active, write-mode messages wait for it too.

Each queued item has a row of controls (hover reveals them, and they stay visible while you work):

| Control           | Icon  | What it does                                                                                            |
| ----------------- | ----- | ------------------------------------------------------------------------------------------------------- |
| **Merge**         | ⑂     | Fold the message into the one above it, so both go out as a single message in the upper one's place     |
| **Edit**          | ✏️    | Reopen the message to change its text or add, annotate, and remove image attachments before it's sent   |
| **Copy**          | ⧉     | Copy the message text (or the command) to the clipboard                                                 |
| **Hold / Resume** | ⏸ / ▶ | Hold a message so the queue skips over it, then resume it later. Held items show a **HELD** badge       |
| **Reorder**       | ⠿     | Drag any item by its handle to change the order they'll be sent (available once two or more are queued) |
| **Remove**        | ✕     | Delete a message from the queue so it's never sent (asks for confirmation)                              |

**Editing** is only offered for messages, not slash commands. Agents can edit a queued message with `maestro-cli queue edit <item-id> --agent <id> --text "..."`, move one with `maestro-cli queue move <item-id> --agent <id> --to <position>`, and Force Send one with `maestro-cli queue send-now <item-id> --agent <id>`. See [Merging queued messages](#merging-queued-messages) for when **Merge** appears. Only genuinely long messages are truncated behind a **Show all** toggle (short ones render in full, since collapsing them would save nothing), and attached images collapse behind a click-to-expand thumbnail strip (click a thumbnail to open it full-size in the carousel).

### Merging queued messages

Queued two messages that belong together? **Merge** folds a message into the one above it, so they go out as a single message.

- **When it shows:** only when there is a message above to merge into, for the same tab. The first message on a tab never shows it. Neither does a message whose card above is a slash command, a message that starts with an `@mention` (another agent answers those), or a turn waiting on a consult.
- **Confirmation:** a dialog shows both messages and asks you to confirm, because a merge cannot be undone. **Merge** has focus, so `Enter` accepts and `Esc` cancels.
- **Result:** the upper message keeps its place in the queue, its hold state, and its model and effort. The lower message's text follows it as a new paragraph (one blank line between them), and its images are added after the upper message's.

Merge is on the queued cards in the chat and in the [Execution Queue view](#execution-queue-view). Agents can do the same with `maestro-cli queue merge <item-id> --agent <id>`.

### Force Send

A queued item carries a **Force Send** button that dispatches that message immediately instead of waiting its turn in the cross-tab queue. On a quiet agent it just sends. When another tab in the same agent is already working, it runs the message in parallel and a confirmation lists which other tabs are busy first - which needs [Forced Parallel Execution](./features) enabled, so with that setting off the button is dimmed, and clicking it explains why and offers a link that jumps straight to the setting. The button is hidden when there is nothing to force: the item's own tab is mid-turn, so the item is next in line regardless, or the tab it was queued for is gone. This is the same rule the **Send Now** button in the Execution Queue view follows.

`Cmd+Shift+Enter` / `Ctrl+Shift+Enter` does the same thing from the keyboard, and it works wherever you are in the app - you do not have to click into the input box first. With text in the input, it sends what you typed in parallel; with the input empty, it force-sends the newest eligible queued item.

A message that Force Send ran beside another working tab, or that the chord sent from the input, carries a small hammer icon in the transcript, so you can tell later which messages jumped the queue.

### Steer

While a turn is running, a queued message for that tab can carry a **Steer** button instead. Steering hands the message to the turn already in progress, so the agent can change course without waiting for the turn to end. It is offered only where the running turn can take input: a Claude Code agent on the interactive token source, or a Codex agent on the [app-server transport](./provider-notes). A message with images or an `@mention` is not steerable and sends normally when the turn ends. A message with images still shows the Steer button, dimmed, and its tooltip says to remove the image to steer the text alone. The same holds on Claude Code for a message that starts with `/` or `!`, which its editor would read as a command.

`Opt+Cmd+Enter` / `Alt+Ctrl+Enter` (**Steer Running Turn**) does the same thing from the keyboard, wherever you are in the app. With text in the input, it sends what you typed as a steer; if the tab is idle, that is an ordinary send. With the input empty, it steers the newest queued message on the tab. When a message cannot be steered, it stays queued and a notice says why. The chord can be rebound or cleared in **Settings → Shortcuts**, and the same action is in the command palette.

A steered message is headed with the Steer button's arrow in the transcript, and the header says what the agent did with it. **Steering the running turn** shows while the agent has the text and has not yet acted on it. **Steered into the running turn**, with a check, means the turn took the message and changed course; the bubble is indented and joined by a line to the turn it steered. **Sent as a follow-up** means the agent could not fold the message in and runs it as a follow-up after the turn ends, so that bubble stands on its own. If the agent never takes the message, it goes back in the queue and leaves the transcript, so only a message the agent has keeps the header. The agent is told to answer each steer in its final reply, because the transcript keeps only that reply and drops what the agent writes between tool calls.

Force Send and Steer are a pair. A queued card offers one or the other, never both, because Force Send needs the message's tab idle and Steer needs it mid-turn.

A result that comes back from `maestro-cli dispatch --notify-on-complete` while its tab is mid-turn waits in the queue and never offers Steer. It is another agent's report, not your message, so it runs as its own turn once the tab is idle instead of being typed into the turn already running.

|                     | Force Send                                                                                              | Steer                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Use it when         | The message's tab is idle and the queue is holding it                                                   | The message's tab is working                                                  |
| What it does        | Starts the message as its own turn now                                                                  | Hands the message to the turn in progress                                     |
| Keyboard            | `Cmd+Shift+Enter` / `Ctrl+Shift+Enter`                                                                  | `Opt+Cmd+Enter` / `Alt+Ctrl+Enter`                                            |
| Needs               | Forced Parallel Execution: always for the chord, and for the button only to run beside another busy tab | Claude Code on the interactive token source, or Codex on app-server transport |
| Mark on the message | Hammer                                                                                                  | Arrow                                                                         |

### Send button menu

While the agent is working, clicking **Send** opens a small menu instead of sending, so you can pick how the message goes:

| Row        | What it does                                                      | Keyboard                               |
| ---------- | ----------------------------------------------------------------- | -------------------------------------- |
| Queue      | Queues the message behind the running turn, the same as Enter     | `Enter`                                |
| Force Send | Sends now, beside a working tab (needs Forced Parallel Execution) | `Cmd+Shift+Enter` / `Ctrl+Shift+Enter` |
| Steer      | Hands the message to the turn in progress (see [Steer](#steer))   | `Opt+Cmd+Enter` / `Alt+Ctrl+Enter`     |
| Queue Held | Queues the message paused. It waits until you resume its card     | none                                   |

A row that cannot run right now is dimmed and says why in one line. Force Send while Forced Parallel Execution is off jumps to that setting when you click it. The `?` next to Steer explains how to get steering on this agent: switch a Claude Code agent to the TUI token source, or a Codex agent to the app-server transport. For any other provider, it links a pre-filled feature request.

When the agent is idle, or the input is empty, a click just sends. To make every click send at once, turn off **Show this menu on click** in the menu itself, or **Send Button Menu** in **Settings → Conversations**. Your agent can also change it (`maestro-cli settings set sendButtonMenu false`). Only the click changes; the keyboard works the same either way.

On a touch screen (a tablet, or a phone), a tap on **Send** always sends at once, the same as `Enter`, whatever this setting says. Long-press **Send** to open the menu.

Right-click **Send** (or long-press it on a touch screen) to open the menu at any time, even when the agent is idle, the input is empty, or the setting is off. With nothing running, the first row reads **Send** instead of **Queue**, since the message starts at once.

Agents reach the same actions from the CLI: `maestro-cli dispatch <agent> "..." --held` queues a message held, and `maestro-cli queue hold <item-id> --agent <id>` / `queue resume <item-id> --agent <id>` hold or release a queued card. `queue list` shows which items are held.

### Execution Queue view

Press `Cmd+Shift+X` / `Ctrl+Shift+X` (or click the queue indicator) to open the **Execution Queue** - a single view of everything queued across all of your agents. It offers the same per-item controls (merge, edit, copy, hold/resume, reorder, remove) plus a jump-to-agent shortcut, so you can manage a busy fleet from one place. Items are processed sequentially per agent to keep concurrent file edits from colliding.

Type in the **Filter queue** box at the top right to narrow the list, or press `Cmd+F` / `Ctrl+F` to jump to it. Agent and tab names match loosely, like the command palette; message text must contain what you typed. Several words must all match. One filter covers both Current Agent and All Agents, and their counts show the matches. Messages keep their run order and their number in the full queue. Drag to reorder is off until you clear the filter. `Down` moves from the box to the list, and `Esc` clears the filter before it closes the view.

The view is fully keyboard-driven. `Up` / `Down` move a highlight through the queued messages, walking across agent boundaries in the All Agents view, and `Enter` opens an action menu for the highlighted message with everything that card offers - Send Now, Merge into Message Above, Edit, Delete, Hold/Resume, Copy. `Up` / `Down` pick an action in that menu, `Enter` runs it, and `Esc` closes it. Clicking a card also moves the highlight to it. The menu only lists actions the message actually supports, so a queued slash command has no Edit entry, and Merge appears only when an earlier message for the same tab is queued. Messages for different tabs of one agent sit in the same list here, so the message a card merges into can be further up than the card directly above it. The confirmation shows exactly which two messages will join.

Every card here also carries a **Send Now** button, which runs that one item immediately instead of waiting for its turn. Use it to jump an item ahead of the rest of the queue or to release a held message on the spot. The button dims when the item cannot run yet because another tab in that agent is working and Forced Parallel Execution is off; clicking it explains the block and links straight to that setting. It is hidden entirely when there is nothing to force: the item's own tab is already mid-turn, so the item is next in line anyway, or the tab it was queued for is gone. When another tab is working, Send Now confirms first and lists which tabs are busy.

### Draft Messages review

A tab with unsent text, staged images or Design Mode picks shows a pencil on its tab. To review those drafts across every agent at once, choose **Review All Draft Messages** in the command palette (`Cmd+K` / `Ctrl+K`) or **Draft Messages** in the main menu (shown with a count while you have drafts), or press `Opt+Cmd+Shift+D` (`Alt+Ctrl+Shift+D` on Windows and Linux). Rebind it in **Settings -> Shortcuts**.

The review lists one card per draft, grouped by agent, with the same Current Agent / All Agents switch as the Execution Queue. Hover a card to edit its text in place or delete it. Check drafts one by one, or use **Select all**, then click **Send** or **Delete**. Both actions confirm first and list the tabs they touch. A sent draft goes to its own tab through that agent's queue, so it starts at once on an idle agent and waits its turn on a busy one. Drafts in shell or AI-command mode (`!`) and Maestro's own commands (`/history`, `/wizard`) are never listed. From the keyboard: `Up` / `Down` move, `Space` checks, `Enter` edits, `Delete` removes, `Cmd+A` / `Ctrl+A` checks all. The window size you set is remembered. A slash command you saved is sent as that command, and anything staged beside it stays on the tab.

From the command line, `maestro-cli drafts list` shows the same drafts (`--agent <id>` for one agent, `--json` for scripts). `drafts edit <tab-id> "<text>"` replaces a draft's text and keeps its images and picks. `drafts send` and `drafts delete` take tab ids, or `--all` for every draft (of `--agent`, when given). The desktop app must be running.

## Input Toggles

The AI input box includes three toggle buttons that control session behavior:

![Input Toggles](./screenshots/input-toggles.png)

| Toggle        | Shortcut                       | Description                                                          |
| ------------- | ------------------------------ | -------------------------------------------------------------------- |
| **History**   | `Cmd+S` / `Ctrl+S`             | Save a synopsis of each completion to the [History panel](./history) |
| **Read-only** | `Cmd+R` / `Ctrl+R`             | Enable plan/read-only mode - AI can read but not modify files        |
| **Thinking**  | `Cmd+Shift+K` / `Ctrl+Shift+K` | Show streaming thinking/reasoning as the AI works                    |

**Per-tab persistence:** Each toggle state is saved per tab. If you enable Thinking on one tab, it stays enabled for that tab even when you switch away and back.

**Permission mode and ask-back questions:** Claude Code agents also offer a permission mode you cycle by clicking the permission pill in the input toolbar (Full Access -> Standard -> Read-Only). In Standard mode, tool calls that need approval and any `AskUserQuestion` ask-backs appear as in-app prompts you answer inline. In Full Access mode there are no prompts at all: permission checks are bypassed, and an `AskUserQuestion` call cannot be answered, so the turn stalls until you stop the agent. Sending a follow-up message won't unstick it: the message only queues behind the stalled turn, which never completes to dispatch it. Avoid instructing agents to ask questions through tools unless the tab is in Standard mode. See [provider notes](./provider-notes) for the full explanation.

### Configuring Defaults

Set the default state for new tabs in **Settings** (`Cmd+,` / `Ctrl+,`) → **General**:

![Input Toggle Defaults](./screenshots/input-toggles-defaults.png)

| Setting                          | Description                                         |
| -------------------------------- | --------------------------------------------------- |
| **Enable "History" by default**  | New tabs save synopses to History automatically     |
| **Enable "Thinking" by default** | New tabs show thinking/reasoning content by default |

### Send Key Configuration

Configure how messages are sent in each mode:

| Mode                    | Options                | Description                                         |
| ----------------------- | ---------------------- | --------------------------------------------------- |
| **AI Interaction Mode** | `Enter` or `Cmd+Enter` | Choose your preferred send key for AI conversations |
| **Terminal Mode**       | `Enter` or `Cmd+Enter` | Choose your preferred send key for shell commands   |

- When set to `Cmd+Enter` / `Ctrl+Enter`, pressing `Enter` alone creates a new line (for multi-line input)
- When set to `Enter`, use `Shift+Enter` for new lines
- The current send key is displayed in the input box (e.g., "⌘ + Enter")
- **Per-tab override:** Click the send key indicator in the input box to toggle between modes for that tab

## Image Carousel

When working with image attachments, use the **Image Carousel** to view, manage, and remove images.

**To open the Image Carousel:**

- Press `Cmd+Y` / `Ctrl+Y`, or
- Click the image icon in the input box when images are attached

**Carousel controls:**

- **Arrow keys** - Navigate between images
- **Delete** or **Backspace** - Remove the currently selected image
- **Click the X** - Remove an image by clicking its remove button
- **Esc** - Close the carousel

Images can be attached via drag-and-drop, paste, or the attachment button. The carousel shows all images queued for the current message.

## Staged Images

Attached images wait in a thumbnail strip directly above the input box until you send. Their **order in that strip is the order the agent receives them**, so the first thumbnail is Screenshot 1, the second is Screenshot 2, and so on. That is what lets you write "compare Screenshot 1 and Screenshot 3" and have the agent look at the right pictures. With more than one image staged, each thumbnail carries its number so you can read it off the strip instead of counting. A single image needs no label and does not get one.

### Reordering

Drag a thumbnail sideways to move it. The slot numbers follow the drag, so with six or seven screenshots staged you can aim at a number instead of counting positions. A lone thumbnail picks up a number for the length of the drag too.

### The Staged Images organizer

With two or more images staged, an expand button (⤢) appears to the left of the strip, or press `Cmd+Shift+Y` / `Ctrl+Shift+Y`. Either opens the **Staged Images** organizer: the same set of images at a size you can actually tell apart, always numbered, with the same drag-to-reorder.

- **Zoom** with the magnifier buttons in the header, or with the bare `+` and `-` keys (`=` and `_` work too, so you never have to think about Shift). `0` snaps back to 100%, as does clicking the percentage. The size you pick is remembered across sessions.
- **Annotate** or **remove** any image from its thumbnail, exactly as in the strip.
- **Esc** or the ESC pill closes it.

With a single image staged the button is hidden, since there is nothing to compare and nothing to reorder.

### Referring to an image by number

Drag a thumbnail from the strip into the conversation and Maestro types its reference into your message for you, as `Screenshot 1`, `Screenshot 2`, and so on. Drop it anywhere in the chat area, not just on the input box itself.

**References follow the pictures.** If you write `Screenshot 1` and then reorder the strip so that image becomes the third one, Maestro rewrites the reference in your draft to `Screenshot 3`. Swapping two images swaps both references rather than collapsing them onto one number, and numbers you typed for images that did not move are left alone.

<Note>
Reordering rewrites references in the message you are currently composing. Messages you have already sent are unchanged, since the agent has already seen those images in the order they were sent.
</Note>

## Output Filtering

Filter and search through AI output to find specific content or hide noise.

### Global Filter

The global filter applies to all AI output in the current session.

**To open the global filter:**

- Click the filter icon in the output toolbar
- The filter bar appears at the top of the output area

### Per-Response Filters

Each AI response has its own local filter. Hover over a response to reveal the filter icon, then click to open the filter bar for that specific response.

### Filter Modes

| Mode        | Icon       | Description                        |
| ----------- | ---------- | ---------------------------------- |
| **Include** | ➕ (green) | Show only lines matching the query |
| **Exclude** | ➖ (red)   | Hide lines matching the query      |

Click the mode icon to toggle between Include and Exclude.

### Text vs Regex Matching

| Mode           | Indicator | Description                         |
| -------------- | --------- | ----------------------------------- |
| **Plain text** | `Aa`      | Case-insensitive substring matching |
| **Regex**      | `.*`      | Regular expression pattern matching |

Click the indicator to toggle between plain text and regex mode.

### Filter Controls

- **Query input** - Type your search term or regex pattern
- **Esc** - Clear the filter and close the filter bar
- **Click outside** - If the query is empty, the filter bar closes

### Placeholders

The placeholder text updates to reflect the current mode:

- "Include by keyword" / "Exclude by keyword" for plain text
- "Include by RegEx" / "Exclude by RegEx" for regex mode

### Use Cases

**Finding specific content:**

- Set to **Include** mode with plain text
- Type a keyword like "error" or "function"
- Only matching lines are shown

**Hiding verbose output:**

- Set to **Exclude** mode with plain text
- Type patterns like "debug" or "verbose"
- Matching lines are hidden from view

**Complex pattern matching:**

- Enable **Regex** mode
- Use patterns like `\berror\b` for word boundaries
- Or `^\s*#` to match comment lines

## Searching Message History

Two searches cover your conversations, and both accept plain text or a regular
expression (toggle the `Aa` / `.*` chip).

### In the current tab

`Cmd+F` / `Ctrl+F` opens the Find bar over the conversation you're looking at.
Every match is highlighted inline; `Enter` and `Shift+Enter` step forward and
backward through them. A match inside a collapsed `<details>` section opens that
section, so every match shows.

### Across every agent

`Opt+Cmd+F` / `Alt+Ctrl+F` opens [Search](./search), one search over every tab of
every agent, open and recently closed. It is also **Search** in the command
palette, the hamburger menu, and the tab bar's magnifying-glass menu. In the
command palette you can type your query first and pick **Search for "..."**.

Pick a result with `Enter` and Maestro switches to that agent and tab, scrolls to
the message, flashes it, and opens the tab's Find bar on your query, so `Enter` /
`Shift+Enter` continues from there. To search only the agent you're on, pick it
in Search's **Agents** filter.

When [Semantic search](./local-models#semantic-search) has a source that is ready,
Search also shows a **Semantic** chip. With it on you describe what you are looking
for instead of typing exact words, and the messages list by how close they are in
meaning. See [Search by meaning](./search#search-by-meaning).

## Pinned Messages

Pin a message to find it again without scrolling. Hover one of your messages or an
agent reply and click the **pin** icon in its action bar. Click it again to unpin.
Tool calls, thinking, and system notices cannot be pinned.

A pinned message shows a pin under its timestamp, and a pin button with a count
appears at the top right of the conversation. Click it, click a pinned message's
pin marker, or press `Ctrl+Cmd+P` (Quick Actions: "Show Pinned Messages") to open
the pin panel:

- Type to filter. Every word must appear in the pin's name or the message text.
- Click a pin, or press `Enter` on it, to scroll to that message. The panel stays
  open so you can visit several. `Top` and `Bottom` jump to either end.
- Rename a pin with the pencil icon or `F2`. Clear the name to go back to the
  message's first line.
- Unpin with the pin-off icon, `Delete`, or `Backspace`.
- `Escape` clears the filter first, then closes the panel.

Pins belong to the tab. They survive closing and reopening the tab (`Cmd+Shift+T`,
History, or the sessions browser) and restarting Maestro. Forking a tab or sending it
to another agent does not copy its pins.

A pin marked **not loaded** points at a message older than what the tab has read
back. Scroll to the top of the conversation to load earlier messages and the pin
finds it again.

Scripts use `maestro-cli tab pins` (`list`, `add`, `remove`, `rename`, `show`). See
the [CLI docs](./cli#message-pins).

## Deleting a Message

Hover one of your messages and click the trash icon (**Delete message and response**)
in its action bar. The icon turns into an inline **Delete?** with **Yes** and **No**.
**Yes** removes your message and everything after it up to your next message, and
removes the same exchange from the provider's session, so the agent no longer sees it.
This works for agents on an SSH remote too: Maestro edits the session on the remote.

If the provider refuses, nothing is removed and a toast says **Message was not
deleted**: "It remains in the agent's context." followed by the reason. A tab with Grok
history is never edited; the toast **Grok history deletion unavailable** tells you to
manage that session in Grok CLI.

There is no `maestro-cli` verb for deleting a message.

## Agent Task List

When an agent writes a checklist (Claude Code and OpenCode with `TodoWrite`,
Codex with `update_plan`), the checklist shows as a card in the conversation.
The card scrolls away as the conversation grows. To keep the current checklist
in view, turn on **Settings → Display → Agent Task List → Dock the task list
above the composer**. It is off by default.

With the setting on, the newest checklist of the active tab sits in a bar above
the input box:

- Collapsed, the bar shows the task in progress, a completed/total count, and a
  progress bar. Click it to expand the full list.
- The bar updates in place each time the agent rewrites its plan, and it follows
  you when you switch tabs.
- The **X** hides the bar until the agent writes a new checklist.
- A checklist that a subagent writes for its own work does not replace the plan
  in the bar.

**Expand it automatically** (in the same section, off by default) opens each new
checklist to the full list. If you collapse one, it stays collapsed until the
agent's next update.

## Command Interpreter

The command interpreter can be focused for a clean, terminal-only experience when you collapse the left panel.

![Command interpreter](./screenshots/command-interpreter.png)

## Command Terminal

Each agent has a Command Terminal alongside its AI Terminal - a real PTY shell scoped to the agent's working directory. Open a new terminal tab with `Cmd+J` / `Ctrl+J` (or `Ctrl+Shift+` + `` ` ``); close, rename, and reorder it just like an AI tab. Jump to the nearest terminal tab with `Opt+Cmd+J` / `Alt+Ctrl+J`. To switch the current tab between AI and shell in place, run **Switch AI/Shell Mode** from Quick Actions (`Cmd+K` / `Ctrl+K`). It has no key of its own. Right-click (or hover) a terminal tab to open its action menu.

### Scrollback Across Restarts

Terminal tabs survive quitting and reopening Maestro, history included. Each tab's scrollback (colors intact) is saved to disk a few seconds after output settles, and when Maestro relaunches it is written back into the tab above a dim `--- restored from previous session ---` line, with a fresh shell starting underneath at the same working directory. The shell process itself does not survive a quit, so anything that was running needs to be started again (or configured as a startup command, below).

- Up to the most recent 5,000 rows are kept per tab; a very colorful buffer keeps fewer to stay under a 1 MB cap.
- Full-screen programs (`vim`, `less`, `htop`) are not captured - only the normal scrollback is.
- Saved history for closed tabs and removed agents is cleaned up on the next launch.

### Startup Command

Configure a command to run automatically every time a terminal tab's shell is started - including after you quit and reopen Maestro. This is the simplest way to keep something like `npm run dev`, a watcher, or a long-running log tail attached to a specific tab.

**To configure:**

1. Hover the terminal tab and open its action menu.
2. Click **Startup Command…** (right under **Rename**).
3. Enter the command and, optionally, a working directory. The working directory defaults to the agent's working directory if left blank.
4. Click **Save**.

**Behavior:**

- The command runs each time the PTY for that tab is spawned. The most common trigger is launching Maestro after a quit - any open terminal tab is restored, its shell respawned, and the configured command executes.
- Configuring a command on an already-running shell does **not** retroactively run it. The next spawn (app restart, or close-and-reopen the tab) picks it up.
- The configured working directory becomes the shell's spawn directory, so the command starts in the right place even if the tab's last `cd` was somewhere else.
- Leave the command field empty and save to disable the feature for that tab.
- Each terminal tab has its own startup command - one tab can run a dev server while another runs a log tail.

> **SSH agents**: when the agent is configured to run on a remote host, the terminal tab also runs on that host, and the startup command executes remotely (the working directory must be a path on the remote machine).

## Opening Links

Clicking a web link in the AI Terminal, a Command Terminal, a file preview, or a user message opens it in the browser chosen under **Settings -> Environment -> Default Browser**: an in-app Maestro browser tab, or your system browser.

| Gesture                    | Result                                                           |
| -------------------------- | ---------------------------------------------------------------- |
| Click                      | Opens in the default browser                                     |
| `Cmd+Click` / `Ctrl+Click` | Opens in the other browser, for this link only                   |
| Right-click                | Menu: Copy Link, Open in Maestro Browser, Open in System Browser |

### Routing Hints

To make one link always open in a specific browser, whatever the setting and whatever key is held, put a hint in front of its `http://` or `https://`:

| Written as                      | Always opens in                           |
| ------------------------------- | ----------------------------------------- |
| `maestro+http://localhost:5173` | A Maestro browser tab in the active agent |
| `system+https://github.com`     | The system browser                        |

Maestro removes the hint before it opens the page, so the server never sees it, and **Copy Link** copies the address without it. This is useful for a script that prints a local dev-server URL into a terminal tab, or for an agent that links a preview in chat:

```bash
echo "Preview: maestro+http://localhost:5173"
```

```markdown
[dev server](maestro+http://localhost:5173)
```

Hints work in plain terminal output, in OSC 8 terminal hyperlinks, and in markdown links. In chat markdown, write a hinted URL as a link (`[label](maestro+https://...)`) or in angle brackets (`<maestro+https://...>`); a bare hinted URL in markdown is only partly linked. Only `http` and `https` may follow a hint: `maestro+file://...` or `system+ssh://...` opens nothing.

A `file://` link, **Open in Default App**, or any other path Maestro hands to your OS never runs a program. An app, installer, script, or disk image (for example `.app`, `.exe`, `.sh`, `.dmg`, or a file with the executable bit) is shown in your file manager instead, so you can see it and run it on purpose.

## Agent Management

Agents are the core of Maestro - each agent represents an AI coding assistant running in its own workspace.

### Creating Agents

**To create a new agent:**

1. Press `Cmd+N` / `Ctrl+N`, or click the **New Agent** button in the bottom-left sidebar
2. Choose **Manual Setup** or **Guided Setup** (Wizard) - see [Getting Started](./getting-started) for details on each path
3. For Manual Setup: select an available AI provider (Claude Code, Codex, OpenCode, or Factory Droid), choose a working directory, and optionally name the agent

**Advanced configuration options:**

- **New Session Message** - A hidden message prefixed to the first message of every new provider session. Use this for initial context, setup instructions, or persona definitions that should apply at the start of every conversation. Not visible in chat. See [When Each Message Is Sent](#when-each-message-is-sent).
- **Nudge Message** - A hidden message appended to every message you type to the agent. This is useful for persistent instructions or reminders that guide the agent's behavior across all conversations. It is not added to automation. See [When Each Message Is Sent](#when-each-message-is-sent).
- **Auto Drive** - Your standing answers. When a turn ends, a model reads the reply against these instructions and may answer it for you. See [Auto Drive](#auto-drive).
- **Custom Path** - Override the default executable path
- **Custom Arguments** - Additional command-line arguments
- **Environment Variables** - Custom environment variables for the agent process
- **Model Selection** - Choose a specific model and (where supported) reasoning/effort level. This sets the default for new tabs in this agent. You can override the model or effort on any individual tab using the model/effort pill in the input bar - per-tab overrides only affect that tab and don't change the agent default or any other tab.
- **Additional Directories** - Grant the agent access to directories beyond its working directory. Add a row per directory, then toggle **R** (read) and **W** (write) independently: a directory can be read-only reference material, a write-only drop box the agent should never read back, or both. A row with neither toggle lit is inert and is not sent to the agent. Each row also takes an optional **description** - a short hint about what the directory is for or how the agent should use it, which is passed to the agent alongside the access rule. Providers that support directory flags (for example Claude Code's `--add-dir`) also receive these grants natively; the read/write split and the descriptions are always carried in the agent's system prompt. Once an agent has Additional Directories, a **⋯** button appears beside the path in the **Files** panel: pick a directory to browse it there, with **Read** and **Write** columns showing the agent's access and the working directory marked at the top. A strip under the path names the directory you are browsing, and **Main** takes you back. This changes only what the panel shows - the agent still runs in its working directory. Agents can do the same with `maestro-cli files-root`.

  Each response in the transcript is stamped underneath with the model and effort it was actually sent with (alongside the Claude [token source](/provider-notes#token-source) pill, where that applies). The stamp is taken when you press Enter, so changing the model while a turn is streaming labels your next message, never the one already running. A pill is omitted when no override was set and the agent's own default applied.

#### When Each Message Is Sent

The two messages follow different rules. The New Session Message goes with the first turn of a new provider session, no matter how that turn starts. The Nudge Message goes only with a message you type, sent at once or queued.

| How the turn starts                            | New Session Message            | Nudge Message |
| ---------------------------------------------- | ------------------------------ | ------------- |
| Message typed to an idle agent                 | First turn of a new tab        | Every message |
| Message typed while the agent is busy (queued) | First turn of a new tab        | Every message |
| Slash command                                  | First turn of a new tab        | No            |
| `maestro-cli dispatch`, a snooze wake prompt   | First turn of a new tab        | No            |
| `maestro-cli send`                             | Every send without `--session` | No            |
| Auto Run, document tasks (desktop and CLI)     | Every task                     | No            |
| Auto Run, goal-driven (desktop and CLI)        | Every iteration                | No            |
| Cue pipeline                                   | Every run                      | No            |
| Group Chat and `@mention` consults             | No                             | No            |

Auto Run and Cue start a new provider session for each task, iteration, or run, so each one gets the New Session Message. A message that joins a conversation already in progress does not repeat it: the first turn of that conversation already carried it.

If automation needs an instruction on every turn, put it in the New Session Message, in the Auto Run document, or in the Cue prompt. The Nudge Message will not reach it.

### Auto Drive

Many replies need only a "yes" or a small nudge. Auto Drive writes those for you. Turn on the **Auto Drive** switch, under **Nudge Message** in New Agent and Edit Agent, and write down how you would answer. It starts with an example that you can keep, change, or replace:

> If you hit a simple error that looks recoverable, go ahead and try again. If the same error comes back, stop and ask me.

Turn the switch off and the instructions and the model are grayed out but kept for the next time.

When a turn ends, a model reads your last message and the agent's reply against those instructions. If they say what to answer, it sends that message to the same tab. If they do not cover the question, or the work is done, it sends nothing and the turn waits for you.

Most turns end with a report and nothing to answer, so most replies never reach the model. A fast check reads the opening and the end of each reply first. It lets through:

- **A question**, a choice, a request for approval, or an agent that says it is waiting for you.
- **Work your instructions act on without a question**, such as "when you open a pull request, ask for a review".

**The reply filter.** What your instructions cover is in the text, so the text decides the check. When you save instructions, the agent's own provider reads them once on its cheap model and writes a filter: a short list of word patterns, with test replies that must be read and must be skipped.

| Instructions                            | What the model reads                                                          |
| --------------------------------------- | ----------------------------------------------------------------------------- |
| "If it costs less than $5, go ahead."   | Questions that mention a cost. Other questions are skipped.                   |
| "If it can be undone, go ahead."        | Every question.                                                               |
| "If you hit a simple error, try again." | Replies that report an error, and questions about trying again.               |
| "When you finish, run the tests."       | Every reply, because any of them may be finished work. This is the slow case. |

- The provider writes the filter whatever your [Model Map](./local-models#model-map) says, because the local models tested on this job did not write one that passes. It is one short turn each time the text changes, plus up to two more if the first does not pass, and it spends that provider's tokens. The model that reads your replies does not change.
- The filter belongs to the exact text. Change the instructions and the agent writes another. Agents with the same instructions share one.
- Maestro checks it before use: every pattern must be fast on any text, must pass its own test replies, and must not catch many plain reports. If it fails three times, or the provider is down, there is no filter, and **Reply filter** says why.
- With no filter, every question and every failure goes to the model. If your instructions look like they act on finished work, every reply does.
- A reply in a language other than English goes to the model if the check cannot read it.
- **Edit Agent > Auto Drive > Reply filter** is closed by default and shows the filter's state beside its title. Open it to see the patterns and test replies. **Regenerate** has the agent write another. The current one stays in use until the new one passes.

The System Logs show how each reply was sorted, and by which patterns, under the context `[AutoDrive]`. A pattern from the agent's own filter starts with `own:`.

Good instructions name a situation, a limit, and an answer. Combine the ones that fit you:

| Situation          | Instruction                                                                            |
| ------------------ | -------------------------------------------------------------------------------------- |
| Cost               | If there is a cost question and it is less than $5, go ahead and run it.               |
| Reversible actions | If you can take an action and it can be undone, go ahead and take it.                  |
| Simple errors      | If a command fails on a timeout or a rate limit, try it again.                         |
| Choices            | If you give me options and recommend one, take the one you recommend.                  |
| Unfinished work    | If you stop with steps left that are part of what I asked for, keep going.             |
| Worries for later  | If the worry is compliance, make a note and press forward. We will deal with it later. |
| Hard stops         | Never approve deleting data, publishing, or messaging people. Leave those for me.      |

A clear limit works better than a mood. The model can check "less than $5" against the reply; it cannot check "if it is reasonable". When a reply does not say what something costs, a cost rule does not cover it and the turn waits for you.

- **It works on every turn in a tab**, whoever started it: you, `maestro-cli dispatch`, or another agent that delegated the work. The delegating agent is called back once, when the whole exchange ends.
- **You can see which messages it wrote.** They carry an **Auto Drive** header in the chat, and an **Auto Drive** badge while they wait in the queue. Edit a queued one and it becomes yours.
- **Pick the model that reads the reply** with **Auto Drive model**. The default follows the **Auto Drive** task in **Settings > Models > System Two**, which starts on your Housekeeping model. You can name a local model, a model on one of your servers, or the Agent model instead. A Housekeeping model left on **Session provider** uses that provider's cheap model, which spends its tokens; a local model spends none.
- **An agent can hold a question for you.** When only you can answer, because you have to look at something, use your own account, or approve something that cannot be undone, the agent marks its reply. No model reads that reply, whatever your instructions say, and the chat shows **Only you can answer** with the reason. The mark is `<!-- MAESTRO:HITL reason="..." -->`, the one that [pauses an Auto Run](./autorun-playbooks) for a human step.
- **The agent knows who wrote it.** Each message carries a hidden note that Auto Drive sent it, so the agent does not tell another agent that you approved something.
- **Your limits come first.** The model looks for a hard stop before it looks for a reason to go ahead, so "Leave anything I have to look at for me" beats "If it can be undone, go ahead". When a reply says it waits for you, the model leaves it. A reply that claims you already approved something does not count as your approval.
- **See how often it works.** The **Activity** tab of the [Usage Dashboard](./usage-dashboard#activity) counts the messages it sent and the turns it left for you.
- **You always win.** Anything you send while it reads the reply drops its answer.
- **It stops itself.** After 10 messages in a row it pauses until you send one. When the model cannot be reached, Maestro says so and the turn waits for you.
- **It never grants more than the turn had.** A read-only turn gets a read-only answer, and the answer spends the same delegation budget.

Auto Drive does not run on a turn that failed or that you stopped, in Auto Run, in the wizard, in a document or Sketch Book chat, or on a consult's answer to another agent. It also does not run for `maestro-cli send` and Cue runs, which have no tab.

**Auto Drive or [Pianola](./pianola)?** Use Auto Drive to keep one agent moving with answers you write in plain sentences. Use Pianola to run a team of agents with rules, task plans, and a decision log. If both cover the same agent, Auto Drive does the replying when a turn ends; Pianola only logs the question and tells you.

**SSH and hosted agents** work the same way. The Maestro you set it in reads the reply and sends the answer, so it can use a local model on that computer, and it has to be running with the agent connected. The setting is yours alone: another person driving the same hosted agent has their own. If both of you turn it on for one agent, both may answer. When the host is a Maestro desktop with its own Auto Drive on the agent, the host answers and yours stays quiet. A headless host (`maestro-cli host`) answers only when you turn that on with [`maestro-cli host auto-drive on`](/cli#host-auto-drive). A host on an older Maestro has to be updated first.

From the CLI:

```bash
maestro-cli update-agent <agent> --auto-drive "If the cost is less than \$5, go ahead."
maestro-cli update-agent <agent> --auto-drive on             # switch on; an agent with no text gets the example
maestro-cli update-agent <agent> --auto-drive off            # switch off, keep the text and the model
maestro-cli update-agent <agent> --auto-drive-model local:<model-id>
maestro-cli update-agent <agent> --auto-drive-model default  # follow the Auto Drive task
maestro-cli update-agent <agent> --auto-drive ""             # remove it
maestro-cli update-group-settings <group> --auto-drive "..." # default for new agents in a group
maestro-cli models assign auto-drive local:<model-id>        # the task's model, for every agent
maestro-cli show agent <agent> --json                        # read it back (autoDrive)
maestro-cli auto-drive filter -a <agent>                     # the reply filter in use
maestro-cli auto-drive filter -a <agent> --regenerate        # have the agent write another
```

### Editing Agents

Right-click any agent in the left panel and select **Edit Agent...** to modify its configuration. The modal has five tabs: **General** (name, group, working directory, additional directories, new session message, nudge message, Auto Drive), **Harness** (the agent CLI: Claude Code, Codex, OpenCode and so on, plus its custom path, arguments and environment variables), **Models** (model source, tiers, gateway and token proxy, System One), **Peers** (which other agents this one may [consult or delegate to](./agent-delegation)), and **SSH** (remote execution). `Cmd+Shift+[` and `Cmd+Shift+]` (`Ctrl+Shift+[` and `Ctrl+Shift+]` on Windows and Linux) move between the tabs; in Edit Agent, `Cmd+[` and `Cmd+]` (`Ctrl+[` and `Ctrl+]`) do too. A tab shows a dot when it holds a field with an error, and the modal is resizable and remembers its size. The same tabs make up the New Agent dialog and [Group Settings](./features#groups). Model and effort set here apply as the default to new tabs; existing tabs that haven't been overridden also follow this default. To override on a single tab without changing the agent-wide default, use the model/effort pill in that tab's input bar. From the command line, `maestro-cli show agent <agent>` reads the same fields and `maestro-cli update-agent <agent>` writes them (see [Creating, Updating, and Removing Agents](./cli#creating-updating-and-removing-agents)).

Changing the **Agent Harness** here is a plain switch by default. Tabs, transcripts, drafts, queued messages, and file previews are kept; each tab starts a new conversation on the new provider, and switching back resumes the old one. The provider's own settings (binary path, arguments, environment, model, effort) are parked per provider, so switching back restores them too.

Where a converter exists (marked **Carry Over**), you can also check **Convert memory and session history** to carry conversations and project memory across. Conversion is opt-in: it opens a native translation preflight that lists any limits. When the plan has warnings, check **Allow experimental carry-over** beside **Save Changes**; the button stays disabled until you do. Native resume and round-trip conversion remain unverified until live acceptance checks pass. A running turn defers the migration until its final native events are recorded. If the conversion is blocked or fails, a notice says so and saving switches providers without converting.

### Clearing Errors

When an agent shows an **ERR** badge, right-click it and select **Clear Error** (**Clear Errors** when several tabs failed). The item appears only while the agent has an error. It clears the error on every tab, and messages that waited behind the error are sent. An Auto Run paused on an error stays paused until you resume, skip, or abort it.

### Deleting Agents

Right-click an agent and select **Remove Agent** to delete it. This removes the agent from Maestro but does not delete any files or AI session data.

If the agent's group has an [Offboarding prompt](./group-lifecycle), Maestro runs it first and removes the agent when that turn ends or its time limit passes. A dialog shows the turn's progress; **Remove now, skip Offboarding** removes the agent at once.

### Agent Configuration via Quick Actions

Use `Cmd+K` / `Ctrl+K` → "Edit Agent" to quickly access agent configuration for the current session.

## Left Panel Operations

The left panel (sidebar) contains your agent list, groups, and navigation controls.

### Filtering and Search

Press `Cmd+F` / `Ctrl+F` while the sidebar is focused to open the session filter. The filter:

- Searches agent names and AI tab names
- Automatically expands groups containing matches
- Shows matching bookmarked agents
- Searches worktree branch names

### Bookmarks

Pin important agents to the top of the list:

- Right-click an agent → **Add Bookmark**
- Or use the context menu to toggle bookmark status

Bookmarked agents appear in a collapsible "Bookmarks" section at the top of the left panel.

### Groups

Organize agents into groups for better project management:

**Creating groups:**

- `Cmd+K` / `Ctrl+K` → "Create Group"
- Groups have a name and emoji for visual identification

**Moving agents to groups:**

- Right-click an agent → **Move to Group** → Select target group
- Or drag-and-drop agents between groups

**Adding agents to a group:** right-click the group header.

- **New Agent in Group...** creates an agent in that group.
- **Import Agent...**, right below it, imports an agent bundle (from **Export Agent...**) into that group.

**Collapsing/Expanding:**

- Click the group header to collapse or expand
- Groups remember their collapsed state

**Defaults for new agents:**

- Right-click the group header → **Group Settings...** (or `Cmd+K` / `Ctrl+K` → "Group Settings" while an agent in the group is active) to set what a new agent in the group starts with, the text of the group's pill label, and the [Onboarding and Offboarding](./group-lifecycle) prompts the group runs when an agent joins or leaves it. See [Groups](./features#groups).

**Hiding a group:**

Hiding sits between collapsing a group and deleting it. Right-click the group header and choose **Hide Group** to remove the group from the Left Bar. Its agents are not changed: search and the `Cmd+O` / `Ctrl+O` switcher still find them, in a separate tier below the live and idle agents.

- When one or more groups are hidden, a **Show Hidden (N)** button appears at the bottom of the agent list. Click it to show the hidden groups, drawn faded. Click **Hide Hidden (N)** to remove them again.
- To make a group visible again, show the hidden groups, right-click the group, and choose **Unhide Group**.
- A hidden parent group also hides its child groups.
- The group that holds the active agent always stays visible, so you do not lose your place in the list.
- From the CLI: `maestro-cli update-group <group-id> --hide` and `--show`.

### Drag and Drop

Rearrange agents by dragging them:

- Drag agents between groups
- Drag to reorder within a group
- Drag to the "Ungrouped" section to remove from a group

### Context Menu

Right-click any agent for quick actions. The menu is headed by the name of the agent you right-clicked, so you can tell at a glance which agent an action will hit - the menu often pops away from the row it was opened on.

- **Rename** - Change the agent's display name
- **Edit Agent...** - Open configuration modal
- **Agent Tools > Duplicate...** - Create a new agent with the same settings
- **Agent Tools > Export Agent...** - Save the agent to a bundle file: its settings, playbooks, Cue subscriptions and Claude Code assets. Tick **Exact copy** to restore it later on this machine exactly as it was (see [Sharing Pipelines and Agents](./maestro-cue-bundles#exact-copies))
- **Add/Remove Bookmark** - Toggle bookmark status
- **Move to Group** - Organize into groups
- **Move to Window** - Send the agent to another Maestro window
- **Repository** - the full [git menu](#git-actions), for git repositories only
- **Repository > Create Worktree** - Create a git worktree sub-agent (if configured)
- **Repository > Configure Worktrees** - Set up worktree configuration
- **Agent Tools > Configure Maestro Cue** - Set up event-driven automation for this agent
- **Agent Tools > View Delegation Graph** - Open the agent's delegation graph when it has connections
- **Agent Tools > Copy Agent GUID** - Copy the agent's unique identifier
- **Remove Agent** - Delete the agent from Maestro

The git actions here act on the agent you right-clicked, so you can pull or inspect the log of a background agent without switching to it first.

Hover or click **Repository** or **Agent Tools** to open its submenu. With the category focused, **Right Arrow** enters it; **Left Arrow** or **Escape** returns to the category. Press **Escape** again to close the context menu. Running Git operations remain visible on the Repository row while its submenu is closed.

### Sidebar Width

Drag the right edge of the sidebar to resize it. The width is persisted across sessions.

### Collapsed Mode

Click the sidebar toggle (`Opt+Cmd+Left` / `Alt+Ctrl+Left`) to collapse the sidebar to icon-only mode. In collapsed mode:

- Each agent shows as a two-letter badge tinted with its status color (`MR` for "Maestro RC", `Ma` for "Maestro"). Letters are picked across all your agents so no two share a label where the names allow
- The active agent gets a ring and a stronger fill; a red corner dot marks unread messages
- Hover for the full agent tooltip
- Click to select an agent

Prefer the plain status dots? Turn off **Settings → Display → Left Side Panel → Show agent initials when collapsed**.

## Tab Management

Each agent session can have multiple tabs, allowing you to work on different tasks within the same project workspace.

### Automatic Tab Naming

When you send your first message to a new tab, Maestro automatically generates a descriptive name based on your request. This helps you identify tabs at a glance without manual renaming.

**How it works:**

1. When you start a new conversation in a tab, your first message is analyzed
2. An AI generates a concise, relevant name (2-5 words)
3. The tab name updates automatically once the name is generated
4. If you've already renamed the tab, automatic naming is skipped

**Examples of generated tab names:**

| Your message                                     | Generated name          |
| ------------------------------------------------ | ----------------------- |
| "Help me implement user authentication with JWT" | JWT Auth Implementation |
| "Fix the bug in the checkout flow"               | Checkout Bug Fix        |
| "Add dark mode support to the app"               | Dark Mode Support       |
| "Refactor the database queries"                  | Database Query Refactor |

**Configuring automatic tab naming:**

- Go to **Settings** (`Cmd+,` / `Ctrl+,`) → **General**
- Toggle **Automatic Tab Naming** on or off
- Default: Enabled
- Toggle **Shorten long tab names** to cut a generated name longer than 40 characters at the last whole word (for example `Donation Appeal Pages Japanese...`). Default: off, which keeps the full name.

**Wizard tabs:** a tab started with `/wizard` opens as `Wizard`, because it exists before anyone knows what you are planning. It renames itself to `wizard: <topic>` as soon as you say what you want (from the `/wizard <topic>` argument, or from your first message), and to the generated playbook folder once the wizard finishes. Rename it yourself at any point and Maestro leaves your name alone.

**Tabs another agent opens:** when an agent hands work to another agent in a new tab (`maestro-cli dispatch --new-tab`), the tab is named after the agent that sent it and what it asked for, such as `↩ Research Checkout Bug Fix`. With automatic tab naming off, the start of the prompt takes the place of the generated name.

<Note>
Automatic tab naming uses the same AI agent as your session, including SSH remote configurations. The naming request runs in parallel with your main prompt, so there's no delay to your workflow.
</Note>

### Manual Tab Renaming

You can always rename tabs manually:

- Right-click a tab → **Rename Tab**
- Or double-click the tab name to edit it directly
- Manual names take precedence over automatic naming

### Changing a Tab's Model and Effort

Every AI tab can run a different model and a different reasoning effort from the rest of the agent. The pills under the composer set both with the mouse; `Opt+Cmd+.` / `Alt+Ctrl+.` opens a console that sets both without one.

The console puts the two knobs on two axes, so the direction you press matches the axis you see:

| Key                | Does                                                           |
| ------------------ | -------------------------------------------------------------- |
| `Up` / `Down`      | Turn the model wheel. It wraps, so you can run off either end. |
| `Left` / `Right`   | Move along the effort scale. It wraps too.                     |
| Any letter         | Jump the wheel to a model whose name starts with it.           |
| `Cmd+R` / `Ctrl+R` | Re-read the model list (picks up a model you just installed).  |
| `Enter`            | Apply both and close.                                          |
| `Escape`           | Close and leave the tab exactly as it was.                     |

Nothing is written until you press Enter, so browsing costs nothing.

**Typing to find a model.** On an agent with a long catalog, press the first letter or two instead of arrowing: `f` jumps to `fable`, `so` to `sonnet`. Pressing the same letter again walks to the next model that starts with it, so `o`, `o` steps from `opus` to `opus[1m]`. Type `d` to reach `(default)`.

**Without a keyboard.** Click a model row or an effort stop to select it, and double-click to apply and close. Clicking outside the console cancels, the same as Escape.

- Which models and effort levels appear depends on the agent. The caption under the wheel names the vendor of whichever model you are on, which is what tells Claude, OpenAI and Gemini entries apart on a multi-provider CLI like Copilot-CLI.
- After the provider's own models, the wheel lists every model your [Local Models](./local-models) sources serve (Ollama, LM Studio, the Maestro model server), the same ones the model pill's dropdown lists. The caption names the source of the one you are on, and typing a source's name (`olla`) jumps to its models. Applying a source model runs this tab on that source; applying a provider model runs the tab on its provider again. Sources are offered only where the pill offers them: not for an agent on an SSH remote or a hosted agent.
- `(default)` clears the tab's override and falls back to the agent's own setting.
- Not every model honors effort. Agents that expose the knob pass it through, and a model that has no reasoning budget ignores it.
- The effort bars under the stops rise with the level, so you can read where you are on the scale without reading the labels. `(default)` sits apart from the scale and has no bar - it means "let the agent decide" rather than naming a level.

**Picking up a new model.** The model list is read once and then cached. After you add a model to the provider (for example `ollama pull` for an OpenCode agent backed by Ollama), press `Cmd+R` / `Ctrl+R` in the console, click the refresh icon beside **Model**, or click **Refresh** at the top of the model pill's dropdown. A flash reports how many models were found and how many are new. A refresh from any of these places, from **Settings -> Agents**, or from `maestro-cli list models <provider> --refresh` updates every model picker on screen.

**Sizing the model menu.** Drag the grip in the corner of the model pill's dropdown, or either free edge, to make it wider or taller. Maestro remembers the size across restarts. Double-click the grip or an edge to go back to the default.

You can also reach it from Quick Actions (`Cmd+K` / `Ctrl+K`) as **Change Tabs Model and Effort**. It applies to AI tabs only.

### Tiling Tabs

Tiling splits the Main Panel so several tabs are on screen at once: an agent conversation above a terminal, a file next to the browser, two chats side by side. Any tab type can be tiled with any other, and a tiled set behaves like one tab in the tab bar.

**Creating a tile from the keyboard**

The fastest route is Quick Actions (`Cmd+K` / `Ctrl+K`). Type `tile` to see the whole family:

| Command                     | Result                                                |
| --------------------------- | ----------------------------------------------------- |
| **Tile New AI Chat Below**  | New AI chat takes the bottom half of the current view |
| **Tile New Browser Below**  | New browser tab takes the bottom half                 |
| **Tile New File Below**     | New blank file tab takes the bottom half              |
| **Tile New Terminal Below** | New terminal takes the bottom half                    |

Each of the four also has a key of its own, on `Ctrl+Cmd` beside the rest of the pane commands: `Ctrl+Cmd+T` AI chat, `Ctrl+Cmd+B` browser, `Ctrl+Cmd+F` file, `Ctrl+Cmd+J` terminal. The letter matches the plain "new tab" chord, so the tiled twin is that letter with one more modifier. On Windows and Linux the second modifier is the Windows / Super key.

Any of the four can be rebound: open **Settings → Shortcuts** (`Cmd+,` / `Ctrl+,`), find the one you want, and click it to record whatever combination you like. Quick Actions shows your binding next to the command.

Each one creates the tab and places it in a single step, so you never have to open a tab and then drag it into position. The tab you were looking at keeps the top half.

**The new pane takes the keyboard**, so you can start typing immediately without reaching for the mouse. Where the caret lands depends on what you tiled:

| New pane | Where you start typing                                             |
| -------- | ------------------------------------------------------------------ |
| AI chat  | The chat input, ready for a prompt                                 |
| Terminal | The command prompt, ready for a command                            |
| Browser  | The address bar, with the current URL selected so you type over it |
| File     | The editor, on a blank Untitled file - handy for a quick note      |

If a pane needs a moment to appear (a browser starting up, a file editor loading for the first time), Maestro waits for it and puts the caret in as soon as it is ready.

The same rule holds for a plain new tab, not just a tiled one. A new file tab (`Opt+N` / `Alt+N`) opens a blank Untitled file with the caret already in the editor, and a new browser tab (`Cmd+B` / `Ctrl+B`) opens blank with the caret in the address bar, so you can type where you are going straight away. If you would rather a new browser tab land on a page, set one under **Settings -> Environment -> Browser Home URL**.

If a tile is already on screen, the split happens inside the pane you are working in rather than under the whole grid. That is what lets you build a layout one command at a time: tile a terminal under your chat, click into the terminal, then tile a browser under that.

**Creating a tile by dragging**

Drag a tab from the tab bar onto the content area of the tab that is showing. The pane lights up in four regions - drag toward the edge you want the tab to land on, and release. A left or right drop puts the panes side by side, a top or bottom drop stacks them.

**Working inside a tile**

- Drag the divider between two panes to resize them.
- Click any pane to focus it. The focused pane shows a highlight ring, and it is the pane your typing goes to.
- A file pane shows its floating font-zoom (**Aa**) and Table of Contents buttons only while it has focus, so a row of tiled documents is not covered in buttons. Moving focus away also closes an open Table of Contents.
- Drag one pane onto the middle of another to swap their positions, or onto an edge to re-slice the layout.

**The group chip**

A tiled set appears in the tab bar as a single chip, in the position of the first tab that went into it. It navigates, numbers, reorders, and drags like any other tab, so `Cmd+1`, Next/Previous Tab, and dragging it along the bar all treat the whole layout as one item.

New groups are named after the tab you tiled against, as **Group: Some Tab**. The chip carries a grid glyph until you give it an icon.

Hover the chip to reveal its menu:

| Menu item                        | What it does                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Rename group**                 | Edit the name inline on the chip. `Enter` commits, `Esc` cancels. Submitting a blank name restores the automatic one rather than leaving the chip unlabeled. |
| **Change icon**                  | Opens the emoji picker. The chosen emoji replaces the grid glyph on the chip.                                                                                |
| **Break apart**                  | Returns every pane to the tab bar as an individual tab, in the chip's old position rather than at the end.                                                   |
| **Close group**                  | Closes every tab in the group after a confirmation (`Enter` confirms). Focus moves to the chip beside it. Closed AI tabs can be reopened like any other.     |
| **Move to First / Move to Last** | Jumps the chip to either end of the tab bar, the keyboard counterpart to dragging it.                                                                        |

**Double-click the chip** to rename it without opening the menu.

Renaming, breaking apart, and closing are also in Quick Actions (`Cmd+K` / `Ctrl+K`) as **Rename Tab Group**, **Break Apart Tab Group**, and **Close Tab Group**, which act on the group currently showing. Break apart and close both ask for confirmation first. Breaking apart closes nothing - the panes become ordinary tabs again and you can tile them whenever you like.

<Note>
**Change icon** lives on the chip menu only, and the picker has no "no icon" entry - once a group has an emoji, the way back to the plain grid glyph is to break the group apart and tile it again.
</Note>

The icon and name belong to the group, so they survive reordering, resizing, and moving panes around inside it. They do not outlive the group itself: closing a pane so only one is left dissolves the group automatically, and the survivor returns to the tab bar under its own name. Breaking a group apart discards the name and icon the same way, so re-tiling those tabs gives you a fresh **Group:** name to rename again.

One exception is undo. If you close a pane and reopen it with `Cmd+Shift+T` / `Ctrl+Shift+T`, Maestro puts it back in the tile it came from - on the same side of the same neighbor - and rebuilds the group with its original name and icon if the group had since dissolved.

See [Pane Shortcuts](./keyboard-shortcuts#pane-shortcuts-tiled-tabs) for moving focus between panes, splitting, maximizing, and rebalancing from the keyboard.

### Snoozing Tabs

Snooze hides a tab until a moment you choose, then brings it back with a notification you have to dismiss. It's the email-snooze idea applied to your workspace: park work you can't act on yet without closing it or letting it clutter the tab bar.

Hover a tab and choose **Snooze Tab**, press `Opt+Cmd+S` / `Alt+Ctrl+S`, or run **Snooze Tab** from Quick Actions (`Cmd+K` / `Ctrl+K`). The shortcut and Quick Actions act on the active AI tab; the hover menu works on every kind of tab, and a tiled group's chip menu offers **Snooze group** to park the whole layout at once.

What comes back differs by what you parked, and the difference is the point:

| What you snooze | What comes back                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------- |
| **AI tab**      | The conversation verbatim, transcript and provider session intact                                                 |
| **File tab**    | The file reopened at its path. If the file has since been deleted or moved, you're told instead                   |
| **Browser tab** | The page reloaded at its URL                                                                                      |
| **Terminal**    | The tab and its position, at the same working directory. A shell can't be parked, so it comes back as a fresh one |
| **Tiled group** | The whole layout - split direction, sizes, focused pane - with every pane that still exists                       |

**Choosing when it comes back**

The snooze dialog gives you three ways to pick a time, and always previews the exact moment it resolved to before you commit:

- **Presets** - Later today, This evening, Tomorrow, This weekend, Next week, Next month. Presets that have already passed for the day drop off the list.
- **Free-form text** - type it the way you'd say it:

| What you type                         | When it comes back                            |
| ------------------------------------- | --------------------------------------------- |
| `1d`, `10h`, `45m`                    | That far from now                             |
| `2 weeks`, `3 days`, `1d 4h`          | Compound durations work too                   |
| `tomorrow`, `next week`, `next month` | 9:00 AM on that day                           |
| `tonight`                             | 6:00 PM today                                 |
| `friday`                              | The upcoming Friday                           |
| `next friday`                         | Friday of the following week                  |
| `3pm`, `15:45`                        | Today if it's still ahead, otherwise tomorrow |
| `friday 3pm`, `tomorrow at 9am`       | A day plus a time                             |
| `aug 5`, `2026-08-05`, `12/25 6pm`    | A specific date                               |

- **Calendar** - pick a date from the month grid and set a time of day.

![Snooze Tab dialog](./screenshots/snooze-tab.png)

**Note to self**

Every snooze takes an optional note, and that note becomes the body of the notification when the tab returns. This is what turns snooze into a reminder system: leave yourself the reason you're coming back ("check if the migration finished", "review this before standup") instead of rediscovering it later.

**Prompt on return**

Only a conversation can be given work to do, so this box appears when you snooze an **AI tab**, or a **tiled group** that holds at least one AI pane. It is hidden for a file, browser, or terminal tab, which have no agent to send it to.

The second optional box is addressed to the agent rather than to you. Whatever you type there is sent as a message the instant the tab comes back, so the work is already underway by the time you read the notification: "re-run the failing tests", "check whether the PR merged and summarize what changed", "pick up the refactor from where we stopped".

The note and the prompt are independent. Use either, both, or neither.

<Note>
The prompt joins the agent's [execution queue](#execution-queue-view) rather than interrupting whatever it is doing. On an idle agent it runs immediately; on a busy one it waits its turn. It also runs if you **Unsnooze** early, because it is written against the tab coming back rather than against the clock.
</Note>

**What happens while a tab is snoozed**

The tab disappears from the tab bar and from tab navigation. The conversation is preserved exactly as you left it, and the tab returns to its original position when it wakes. If you snooze an agent's only tab, a fresh empty tab takes its place so you're never left staring at an empty workspace.

When the time arrives, the tab reappears and Maestro raises a notification that stays until you dismiss it, so a reminder can't scroll past unseen. Click it to jump straight to the tab.

The returning tab also gets a **Back from snooze** card at the end of its conversation, showing how long it was away, when it was due, and the note you left yourself. The notification is momentary, but this card stays in the transcript, so weeks later the tab still explains why it came back.

<Note>
Wakes are delivered by the running app. If Maestro is closed when a snooze comes due, the tab returns the next time you launch - overdue reminders are never silently dropped.
</Note>

**Long snoozes are safe.** Your AI provider owns the conversation transcript and eventually ages old ones out, which would leave a tab snoozed for months coming back empty. Maestro keeps its own copy for the length of every snooze, exactly as it does for [starred sessions](#session-management), and restores it when the tab wakes. That copy is held until the snooze ends, so unstarring a snoozed session does not discard it either.

**Managing snoozed tabs**

Open the list from the search icon in the tab bar → **See All Snoozed Tabs**, or run **See All Snoozed Tabs** from Quick Actions. It shows every snoozed tab across all agents, soonest first, with its note, its prompt on return, and a countdown. Each row offers:

- **Unsnooze** - bring the tab back right now, which also runs its prompt on return if it has one
- **Reschedule** - pick a new time, or edit the note and the prompt (clearing a box removes it)
- **Dismiss** - drop the snooze and the tab, for when you no longer care. Nothing is restored, so a prompt on return never runs.

**Snooze history**

Click **View History** in the Snoozed Tabs header to see snoozes that have already finished. It is one chronological list across every agent, newest first, and each entry keeps the note you left yourself along with when it was due and when it actually came back. Entries are marked by how they ended: came back on schedule, brought back early, or dismissed.

Click any entry to jump back to it. If the tab is still open you land directly on it; if only the agent is still around you land there instead. Entries whose agent has since been deleted are shown but not clickable.

The log keeps the most recent 100 entries; older ones drop off as new ones arrive.

<Note>
Dismissing only discards Maestro's tab. The underlying conversation is still on disk and can be reopened from the Session Explorer.
</Note>

**From the command line**

Everything above is scriptable through `maestro-cli snooze`, which drives the running app - so a snooze made from a terminal shows up in the Snoozed Tabs list, and one made by clicking can be woken from a script. `<when>` takes the same expressions the dialog does, resolved against your own clock, so a typo is reported before anything is parked.

```bash
maestro-cli snooze tab <tab-id> "next fri 3pm" --note "review before standup" \
  --wake-prompt "summarize what changed"
maestro-cli snooze list                 # everything parked, soonest first
maestro-cli unsnooze <snooze-id>        # bring it back now (id prefixes work)
maestro-cli snooze reschedule <snooze-id> "tomorrow 9am"
maestro-cli snooze dismiss <snooze-id>
maestro-cli snooze history --limit 20
```

Find a tab id with `maestro-cli session list`, or pass `active` for the tab on screen. A file, terminal, browser, or group tab is not in that list, so name its owner with `--agent <id>`. Add `--json` to any verb for a machine-readable answer, and `--background` to park or dismiss without the on-screen confirmation.

## Session Management

Browse, star, rename, and resume past sessions. The Session Explorer (`Cmd+Shift+L` / `Ctrl+Shift+L`) shows all conversations for an agent with search, filtering, and quick actions.

![Session tracking](./screenshots/session-tracking.png)
