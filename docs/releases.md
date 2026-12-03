---
title: Release Notes
description: Version history and changelog for Maestro releases
icon: tag
---

# Release Notes

This page documents the version history of Maestro, including new features, improvements, and bug fixes for each release.

<Tip>
Maestro can update itself automatically! This feature was introduced in **v0.8.7** (December 16, 2025). Enable auto-updates in Settings to stay current.
</Tip>

---

## v1.0.x - Red Pen

**Latest: v1.0.5** | Released January 1, 1

true
# 1.0.5 Highlights

📝 **Comment on lines of any file and send them as one review.** Right-click a line, a selection, a line number, or a rendered paragraph in the File Preview or the file editor and pick **Comment on Line(s)**. The comment sits under its lines, the lines it covers are tinted, and every pending comment collects in a Review tray that sends them to the agent as one message (or puts it in the composer for you to edit first). Each comment names its file and lines and quotes the text it was left on, the same way the Git Diff review does, so you can review a plan, a spec, or code the agent has not touched yet. A comment whose lines changed before you sent it is marked Outdated instead of pointing at the wrong text, and pending comments survive closing the tab.

## Also in 1.0.5

- ⏪ **Roll back to an earlier Maestro release.** If an update breaks something for you, open **Check for Updates or Rollback** from the menu or the command palette and expand **Roll back to an earlier version** to pick from up to 15 earlier releases that install on your platform, each with its release notes, then **Restart to Roll Back**. Your agents, settings, and history stay in place.
- ▶️ **Update or quit without waiting for your Auto Runs to finish.** Choose **Restart and Resume Auto Run** in the update dialog, or confirm a quit, and each run picks up after relaunch at the document and loop pass it was on (the task in progress starts over). Goal runs keep the iterations they already spent, and reset-on-completion documents keep the tasks already checked off. Clear **Resume Auto Runs on next launch** in the quit dialog to use the quit as an emergency stop instead.
- 🚨 **Maestro tells you when a Cue subscription keeps failing.** A subscription could fail every run for hours while the Cue dashboard showed it green. Now, after 3 failed or timed-out runs in a row, a red toast names the subscription and the agent and stays until you dismiss it, the agent's Cue icon in the Left Bar turns red, and the Cue dashboard lists it as **Failing**. The next successful run clears it with a short recovery toast. Change the count with `failure_alert_threshold` in `cue.yaml`, or set it to `0` to turn the alert off. Agents now also check a pipeline's health in `maestro-cli cue list` before they tell you it works (your own instructions and CLAUDE.md / AGENTS.md still win). If you customized the Maestro Cue prompt in Settings > Maestro Prompts, you keep your version and can compare it with the new default there.
- 🔠 **Pick a font and size for each heading level.** Settings > Display > Headings sets H1 through H6 separately for the chat, file previews, and Auto Run, and the sizes scale with zoom. Nothing changes until you customize a level, and **Restore Default Headings** puts them all back.
- 🎯 **Design Mode picks now collect as chips above the message box, and you can drag out a region.** Each pick stages a chip you can open to read or edit its note, and the chips expand into the message when you send, so you can gather several elements and still type around them. Drag on the page to pick a whole region with its screenshot, click a crumb on the hover label to pick a parent element, hold `Space` to use the page without leaving Design Mode, or press **Queue** to send one pick as its own message. Design Mode now stays on across page loads, tab switches, and restarts until you press `Esc` or toggle it off.
- 💬 **Ask Claude a side question without adding it to the conversation.** Type `/btw <question>` in a Claude tab and the tab's model answers about the conversation at once, even while the tab is busy. The answer shows on a card above the message box (dismiss it with the X or `Esc`), and nothing lands in the transcript or the agent's context.
- 📂 **Show Unread Agents Only no longer opens your collapsed groups.** A collapsed group stays collapsed while the filter is on, and its unread agents still show as pills on the group header, so turning the filter off no longer undoes your layout.
- ⭐ **Starred Sessions show unread replies and copy their link.** An open starred tab now draws the same red unread dot as an agent row, and a hover button copies the tab's deep link without switching to it.
- 📜 **Menus near the edge of the window scroll instead of running off screen.** Tab action menus, the tiled pane menu, the git menu and its status tooltip, and the activity graph menus now fit the room on screen.
- 📱 **See a page at Desktop, Laptop, Tablet, or Phone width in a browser tab.** A new viewport control beside Design Mode lays the page out at 1440, 1280, 768, or 390 pixels and scales it to fit the tab, or back to Fit. Turning on Design Mode also folds the Left Bar and Right Bar away so the page is not squeezed into its mobile layout, and brings back only the bars it closed (switch this off in Settings > General > Browser).
- ⌨️ **Option and AltGr characters now type in the terminal.** On non-US keyboard layouts, keys such as Option+L (`@`), Option+7 (`|`), and Option+5 (`[`), and the AltGr keys on Windows and Linux, were taken as app shortcuts and never reached the shell. Now only combinations bound to a Maestro shortcut are taken.
- 🧙 **The onboarding wizard catches a taken agent name on the first step.** It used to accept the name, run the whole planning conversation, and then refuse to create the agent at the end. Now Continue stays disabled and the hint under the field names the agent that already has it.
- 📁 **The new-agent wizard can read the folders you add on the Directory screen.** Folders added with **Add Different Folder** never reached the agent, so it could not see or name a reference project while planning or writing your documents. They are now passed to it read-only and listed in its instructions.
- 🍔 **The main menu is easier to scan.** App entries sit together at the top, feature screens follow in alphabetical order, and links, updates, and About are at the bottom.
- ⚡ **Token speed on the Usage Dashboard is easier to read.** Output, Input, and Total each get one card with the average beside the peak, instead of six narrow cards that wrapped every rate onto two lines.
- 📊 **Wide Codex visualizations use the whole message column.** A wide table or chart used to stop at 1024 pixels even when the column had room for more.
- 🔍 **Director's Notes search covers the whole lookback window.** It used to search only the newest 100 entries, by summary and agent name, so older matches came back empty. It now finds tab names, responses, senders, hosts, and Cue trigger names across every entry in the window, and `maestro-cli director-notes history --search` uses the same match.
- 📈 **Goal runs show momentum on the Auto Run card.** Instead of an ETA it cannot work out, the card shows the loop in flight, the average time per loop, what the last loop gained, and how many flat loops in a row count toward the stall stop.
- 🔢 **Auto Run shows one task count everywhere.** In a run over several documents, the header pill counted only the current document while the Thinking pill and the Auto Run card counted all of them.
- 🛰️ **Remote Control keeps its icons and styles after Maestro has been running for days.** On macOS, the browser interface's files started failing once the system cleared its temp folder, and the browser could keep showing the broken copy until you restarted Maestro.
- 💊 **Model and effort pills no longer cover a reply's buttons.** On a narrow message the pills painted over the hover buttons. They now fade only when they actually overlap.
- ✏️ **Edit Agent no longer undoes your last save.** After a save that changed only Additional Directories, the nudge, or the New Session Message, opening Edit Agent from the Left Bar showed the old values, and saving again wrote them back.
- 🐢 **Maestro stays responsive with large Codex conversations.** Listing Codex sessions read every changed conversation file whole, and long Auto Runs grow those files to hundreds of megabytes, so the app slowed down. They are now read in the background, a line at a time.
- 🔴 **Mark a group chat as unread.** Right-click a group chat in the Left Bar for **Mark as Unread** or **Mark as Read**, or press `Cmd+Shift+U` inside an open room. The dot stays until you open the room again.
- 🔄 **Start Fresh in the wizard really starts fresh.** It used to reopen on the prompt and progress of the run you chose to discard.
- 🧊 **A huge history entry no longer freezes the History list.** A failed PR push could write megabytes of log into one entry's summary, and scrolling or searching it into view hung the app. Rows now render a short preview, the entry's details and the Group Chat history list are bounded too, and new entries can no longer store a log that large.
- 🖼️ **Images with a Windows drive path now render.** `![shot](D:/shots/a.png)` and `file:///D:/a.png` used to draw nothing in chat and previews, and right-clicking such a link resolved it under the project folder.
- 🧵 **Claude in TUI mode no longer fails every turn in a conversation that talked about the add-directory dialog.** Resuming such a conversation used to be mistaken for the dialog itself, so the tab and its synopsis failed until you started over. Only the real dialog is answered now.
- 🧩 **Maestro no longer offers to install a provider when only its runtime is missing.** When the provider's CLI is there but the runtime it needs (such as Node.js) is not on your PATH, the error now names that runtime and keeps Try Again, instead of an Install button that would fail for the same reason.
- 👻 **Prompts no longer fail as "truncated" in Claude TUI mode when nothing was lost.** Text pasted from an email or web page often carries zero-width characters that Claude's input drops, and the prompt failed on every retry; those characters are now ignored when Maestro checks that the whole prompt arrived. A resumed conversation also no longer fails this way when the previous turn's Claude was slow to exit.
- ⏳ **A Claude TUI turn sent right after a history synopsis no longer stalls.** The prompt could sit typed but never sent in Claude's input until the turn timed out. Now it goes through.
- 🌌 **Antigravity no longer fails on long prompts on Windows.** A prompt past the Windows command-line limit could not start; Maestro now hands it over on standard input.
- 🏠 **Additional Directories that start with `~` now work on SSH agents.** A `~/ref` grant reached the remote as a folder literally named `~`. It now expands to the remote user's home, including paths with spaces or `!` in them.
- 🔏 **Maestro for Windows is now code signed.** The installer and app carry a verified publisher signature. Because a signed Maestro installs only builds from the same publisher, rolling back on Windows offers only releases built after signing began.
- 📬 **Dispatch callbacks now carry the agent's reply.** A `maestro-cli dispatch` completion callback always reported that no output was captured. It now gets the dispatched turn's own text, or the Auto Run summary when the turn started one.
- 📋 **`maestro-cli cue list` shows when each subscription last fired.** Every subscription used to print "never triggered". It now shows real counts and the last run time, and work dropped from a queue no longer counts as a run.
- 🗄️ **CLI changes reach the app when you use a custom Storage Location.** If that folder was missing, `maestro-cli settings` and the SSH remote commands wrote to the default location, so the app never saw the change.

### Previous Releases in this Series

- **v1.0.4** (November 21, 2026) - Red Pen
- **v1.0.3** (November 12, 2026) - Right on Cue
- **v1.0.2** (October 21, 2026) - Press Run
- **v1.0.1** (October 20, 2026) - Full Orchestra
- **v1.0.0** (October 9, 2026) - Full Orchestra

---

## v0.17.x - Security Release

**Latest: v0.17.8** | Released October 4, 2026

# 0.17.8 Highlights

🔒 **This is a security release, and every user should install it.** Maestro runs a small built-in server so `maestro-cli` and the phone interface can drive the app. Until now that server listened on your whole network from the moment Maestro opened, even with Live off, and it answered requests from any web page. Anyone who got hold of its URL (someone on the same Wi-Fi while you used the phone link, a pairing link that leaked, or a web page that knew the URL) could run commands on your computer through it.

📡 **The server now stays on your computer until you turn Live on.** While the button reads OFFLINE it listens on 127.0.0.1 only, so nothing on your network can reach it, and `maestro-cli` works exactly as before. Turning Live on opens it to your LAN for your phone, and turning Live off closes it again with a fresh token. If a Persistent Web Link let you reach Maestro from your phone with Live off, turn Live on to use it now.

🛡️ **Web pages can no longer drive Maestro, even with the URL.** The server refuses any browser request from a page it did not serve itself, WebSocket connections included, so a malicious site that learns your link gets nothing back. The file `maestro-cli` reads its token from is now readable by your user account only.

## Also in 0.17.8

- 🔁 **Running Maestro behind a reverse proxy?** Have it forward the original `Host` header (nginx: `proxy_set_header Host $host;`, Caddy does this already), or browser requests through it will be refused.
- 🙏 **Thank you to CopperKoi and YoAm**, who found these problems and reported them responsibly, and to notwo1f, CopperKoi's mentor, who guided the audit. The full write-up is in advisory [GHSA-q8p2-cpg2-fhpc](https://github.com/RunMaestro/Maestro/security/advisories/GHSA-q8p2-cpg2-fhpc).

### Previous Releases in this Series

- **v0.17.7** (October 4, 2026) - Maestro Cue
- **v0.17.6** (October 2, 2026) - Maestro Cue
- **v0.17.5** (September 25, 2026) - Maestro Cue
- **v0.17.4** (September 21, 2026) - Maestro Cue
- **v0.17.3** (July 4, 2026) - Maestro Cue
- **v0.17.2** (June 27, 2026) - Maestro Cue
- **v0.17.1** (June 20, 2026) - Maestro Cue
- **v0.17.0** (June 15, 2026) - Maestro Cue

---

## v0.15.x - Maestro Symphony

**Latest: v0.15.3** | Released April 5, 2026

# Major 0.15.x Additions

🎶 **Maestro Symphony** — Contribute to open source with AI assistance! Browse curated issues from projects with the `runmaestro.ai` label, clone repos with one click, and automatically process the relevant Auto Run playbooks. Track your contributions, streaks, and stats. You're contributing CPU and tokens towards your favorite open source projects and features.

🎬 **Director's Notes** — Aggregates history across all agents into a unified timeline with search, filters, and an activity graph. Includes an AI Overview tab that generates a structured synopsis of recent work. Off by default, gated behind a new "Encore Features" panel under settings. This is a precursor to an eventual plugin system, allowing for extensions and customizations without bloating the core app.

🏷️ **Conductor Profile** — Available under Settings > General. Provide a short description on how Maestro agents should interface with you.

🧠 **Three-State Thinking Toggle** — The thinking toggle now cycles through three modes: off, on, and sticky. Sticky mode keeps thinking content visible after the response completes. Cycle with CMD/CTRL+SHIFT+K.

🤖 **Factory.ai Droid Support** — Added support for the [Factory.ai](https://factory.ai/product/cli) droid agent. Full session management and output parsing integration.

## Changes in v0.15.3

- **CLI settings management:** Full `maestro-cli settings` command suite — list, get, set, and reset any Maestro setting from the command line. Includes per-agent configuration (custom paths, args, env vars, model overrides). Supports category filtering, verbose descriptions, and machine-readable JSON output for scripting
- **Live settings reload:** Settings changes made via the CLI are automatically detected by the running desktop app — no restart required
- **Plan-Mode toggle:** Claude Code and OpenCode agents now show "Plan-Mode" instead of "Read-Only" for the read-only toggle, matching their native terminology
- **Solarized Dark theme:** New Solarized Dark color theme with tuned contrast for tags, code blocks, and pill labels
- **Files pane icon theme:** Choose between default and rich icon themes in the files pane — rich theme adds colorful, language-specific icons for 70+ file types and folder categories. Toggle under Settings > Display
- **Persistent web link:** The web/mobile interface link now persists across app restarts — no need to re-enable it each session
- **OpenCode v1.2+ session support:** Automatically reads OpenCode's new SQLite session storage format alongside the legacy JSONL format
- **Group chat @mentions:** Use `@agent-name` syntax in the prompt composer to direct messages to specific agents in group chat
- **Group chat over SSH:** Group chat synthesis and moderation now run correctly on SSH remote agents instead of always spawning locally
- **Group chat participant management:** Remove button on participant cards lets you remove stale or unwanted participants from a group chat
- **Batch resume/abort:** New controls in the right panel for resuming or aborting batch operations
- **Default worktree directory:** Worktree configuration now defaults to the parent of the agent's working directory instead of blank
- **Drawfinity in Symphony:** Added Drawfinity to the Symphony project registry

### Previous Releases in this Series

- **v0.15.2** (March 12, 2026) - Maestro Symphony
- **v0.15.1** (March 3, 2026) - Maestro Symphony

---

## v0.14.x - Doc Graphs, SSH Agents, Inline Wizard

**Latest: v0.14.5** | Released January 24, 2026

Changes in this point release include:

- Desktop app performance improvements (more to come on this, we want Maestro blazing fast) 🐌
- Added local manifest feature for custom playbooks 📖
- Agents are now inherently aware of your activity history as seen in the history panel 📜 (this is built-in cross context memory!)
- Added markdown rendering support for AI responses in mobile view 📱
- Bugfix in tracking costs from JSONL files that were aged out 🏦
- Added BlueSky social media handle for leaderboard 🦋
- Added options to disable GPU rendering and confetti 🎊
- Better handling of large files in preview 🗄️
- Bug fix in Claude context calculation 🧮
- Addressed bug in OpenSpec version reporting 🐛

The major contributions to 0.14.x remain:

🗄️ Document Graphs. Launch from file preview or from the FIle tree panel. Explore relationships between Markdown documents that contain links between documents and to URLs.

📶 SSH support for agents. Manage a remote agent with feature parity over SSH. Includes support for Git and File tree panels. Manage agents on remote systems or in containers. This even works for Group Chat, which is rad as hell.

🧙‍♂️ Added an in-tab wizard for generating Auto Run Playbooks via `/wizard` or a new button in the Auto Run panel.

# Smaller Changes in 014.x

- Improved User Dashboard, available from hamburger menu, command palette or hotkey 🎛️
- Leaderboard tracking now works across multiple systems and syncs level from cloud 🏆
- Agent duplication. Pro tip: Consider a group of unused "Template" agents ✌️
- New setting to prevent system from going to sleep while agents are active 🛏️
- The tab menu has a new "Publish as GitHub Gist" option  📝
- The tab menu has options to move the tab to the first or last position 🔀
- [Maestro-Playbooks](https://github.com/pedramamini/Maestro-Playbooks) can now contain non-markdown assets 📙
- Improved default shell detection 🐚
- Added logic to prevent overlapping TTS notifications 💬
- Added "Toggle Bookmark" shortcut (CTRL/CMD+SHIFT+B) ⌨️
- Gist publishing now shows previous URLs with copy button 📋

Thanks for the contributions: @t1mmen @aejfager @Crumbgrabber @whglaser @b3nw @deandebeer @shadown @breki @charles-dyfis-net @ronaldeddings @jlengrand @ksylvan

### Previous Releases in this Series

- **v0.14.4** (January 11, 2026) - Doc Graphs, SSH Agents, Inline Wizard
- **v0.14.3** (January 9, 2026) - Doc Graphs, SSH Agents, Inline Wizard
- **v0.14.2** (January 7, 2026) - Doc Graphs, SSH Agents, Inline Wizard
- **v0.14.1** (January 6, 2026) - Doc Graphs, SSH Agents, Inline Wizard
- **v0.14.0** (January 2, 2026) - Document Graphs and Agents over SSH

---

## v0.13.x - Playbook Exchange & Usage Dashboard

**Latest: v0.13.2** | Released December 29, 2025

### Changes

- TAKE TWO! Fixed Linux ARM64 build architecture contamination issues 🏗️

### v0.13.1 Changes
- Fixed Linux ARM64 build architecture contamination issues 🏗️
- Enhanced error handling for Auto Run batch processing 🚨

### v0.13.0 Changes
- Added a global usage dashboard, data collection begins with this install 🎛️
- Added a Playbook Exchange for downloading pre-defined Auto Run playbooks from [Maestro-Playbooks](https://github.com/pedramamini/Maestro-Playbooks) 📕
- Bundled OpenSpec commands for structured change proposals 📝
- Added pre-release channel support for beta/RC updates 🧪
- Implemented global hands-on time tracking across sessions ⏱️
- Added new keyboard shortcut for agent settings (Opt+Cmd+, | Ctrl+Alt+,) ⌨️
- Added directory size calculation with file/folder counts in file explorer 📊
- Added sleep detection to exclude laptop sleep from time tracking ⏰

### Previous Releases in this Series

- **v0.13.1** (December 29, 2025) - Playbook Exchange & Usage Dashboard
- **v0.13.0** (December 29, 2025) - Playbook Exchange & Usage Dashboard

---

## v0.12.x - Thinking, Spec-Kits, Context Management

**Latest: v0.12.3** | Released December 28, 2025

The big changes in the v0.12.x line are the following three:

## Show Thinking
🤔 There is now a toggle to show thinking for the agent, the default for new tabs is off, though this can be changed under Settings > General. The toggle shows next to History and Read-Only. Very similar pattern. This has been the #1 most requested feature, though personally, I don't think I'll use it as I prefer to not see the details of the work, but the results of the work. Just as we work with our colleagues. 

## GitHub Spec-Kit Integration
🎯 Added [GitHub Spec-Kit](https://github.com/github/spec-kit) commands into Maestro with a built in updater to grab the latest prompts from the repository. We do override `/speckit-implement` (the final step) to create Auto Run docs and guide the user through their execution, which thanks to Wortrees from v0.11.x allows us to run in parallel!

## Context Management Tools
📖 Added context management options from tab right-click menu. You can now compress, merge, and transfer contexts between agents. You will received (configurable) warnings at 60% and 80% context consumption with a hint to compact.

## Changes Specific to v0.12.3:
- We now have hosted documentation through Mintlify 📚
- Export any tab conversation as self-contained themed HTML file 📄
- Publish files as private/public Gists 🌐
- Added tab hover overlay menu with close operations and export 📋
- Added social handles to achievement share images 🏆

### Previous Releases in this Series

- **v0.12.1** (December 27, 2025) - Thinking, Spec-Kits, Context Management
- **v0.12.0** (December 25, 2025) - Thinking, Spec-Kits, Context Management

---

## v0.11.x - Worktrees

**Latest: v0.11.0** | Released December 22, 2025

🌳 Github Worktree support was added. Any agent bound to a Git repository has the option to enable worktrees, each of which show up as a sub-agent with their own write-lock and Auto Run capability. Now you can truly develop in parallel on the same project and issue PRs when you're ready, all from within Maestro. Huge improvement, major thanks to @petersilberman.

# Other Changes

- @ file mentions now include documents from your Auto Run folder (which may not live in your agent working directory) 🗄️
- The wizard is now capable of detecting and continuing on past started projects 🧙
- Bug fixes 🐛🐜🐞

---

## v0.10.x - Group Chat

**Latest: v0.10.2** | Released December 22, 2025

### Changes

- Export group chats as self-contained HTML ⬇️
- Enhanced system process viewer now has details view with full process args 💻
- Update button hides until platform binaries are available in releases. ⏳
- Added Auto Run stall detection at the loop level, if no documents are updated after a loop 🔁
- Improved Codex session discovery 🔍
- Windows compatibility fixes 🐛
- 64-bit Linux ARM build issue fixed (thanks @LilYoopug) 🐜
- Addressed session enumeration issues with Codex and OpenCode 🐞
- Addressed pathing issues around gh command (thanks @oliveiraantoniocc) 🐝

### Previous Releases in this Series

- **v0.10.1** (December 21, 2025) - Group Chat
- **v0.10.0** (December 21, 2025) - Group Chat

---

## v0.9.x - Codex & OpenCode Support

**Latest: v0.9.1** | Released December 18, 2025

### Changes

- Add Sentry crashing reporting monitoring with opt-out 🐛
- Stability fixes on v0.9.0 along with all the changes it brought along, including...
  - Major refactor to enable supporting of multiple providers 👨‍👩‍👧‍👦
  - Added OpenAI Codex support 👨‍💻
  - Added OpenCode support 👩‍💻
  - Error handling system detects and recovers from agent failures 🚨
  - Added option to specify CLI arguments to AI providers ✨
  - Bunch of other little tweaks and additions 💎

### Previous Releases in this Series

- **v0.9.0** (December 18, 2025) - Codex & OpenCode Support

---

## v0.8.x - Nudge Messages

**Latest: v0.8.8** | Released December 17, 2025

### Changes

- Added "Nudge" messages. Short static copy to include with every interactive message sent, perhaps to remind the agent on how to work 📌
- Addressed various resource consumption issues to reduce battery cost 📉
- Implemented fuzzy file search in quick actions for instant navigation 🔍
- Added "clear" command support to clean terminal shell logs 🧹
- Simplified search highlighting by integrating into markdown pipeline ✨
- Enhanced update checker to filter prerelease tags like -rc, -beta 🚀
- Fixed RPM package compatibility for OpenSUSE Tumbleweed 🐧 (H/T @JOduMonT)
- Added libuuid1 support alongside standard libuuid dependency 📦
- Introduced Cmd+Shift+U shortcut for tab unread toggle ⌨️
- Enhanced keyboard navigation for marking tabs unread 🎯
- Expanded Linux distribution support with smart dependencies 🌐
- Major underlying code re-structuring for maintainability 🧹
- Improved stall detection to allow for individual docs to stall out while not affecting the entire playbook 📖 (H/T @mattjay)
- Added option to select a static listening port for remote control 🎮 (H/T @b3nw)

### Previous Releases in this Series

- **v0.8.7** (December 16, 2025) - Automatic Updates
- **v0.8.6** (December 16, 2025) - Markdown Improvements
- **v0.8.5** (December 15, 2025) - Worktrees
- **v0.8.4** (December 14, 2025) - Leaderboard
- **v0.8.3** (December 14, 2025) - Leaderboard
- **v0.8.2** (December 14, 2025) - RunMaestro.ai Leaderboard
- **v0.8.1** (December 13, 2025) - RunMaestro.ai Leaderboard (Signed!)
- **v0.8.0** (December 12, 2025) - RunMaestro.ai Leaderboard

---

## v0.7.x - Onboarding and Interface Tour

**Latest: v0.7.4** | Released December 12, 2025

Minor bugfixes on top of v0.7.3:

# Onboarding, Wizard, and Tours
- Implemented comprehensive onboarding wizard with integrated tour system 🚀
- Added project-understanding confidence display to wizard UI 🎨
- Enhanced keyboard navigation across all wizard screens ⌨️
- Added analytics tracking for wizard and tour completion 📈
- Added First Run Celebration modal with confetti animation 🎉

# UI / UX Enhancements
- Added expand-to-fullscreen button for Auto Run interface 🖥️
- Created dedicated modal component and improved modal priority constants for expanded Auto Run view 📐
- Enhanced user experience with fullscreen editing capabilities ✨
- Fixed tab name display to correctly show full name for active tabs 🏷️
- Added performance optimizations with throttling and caching for scrolling ⚡
- Implemented drag-and-drop reordering for execution queue items 🎯
- Enhanced toast context with agent name for OS notifications 📢

# Auto Run Workflow Improvements
- Created phase document generation for Auto Run workflow 📄
- Added real-time log streaming to the LogViewer component 📊

# Application Behavior / Core Fixes
- Added validation to prevent nested worktrees inside the main repository 🚫
- Fixed process manager to properly emit exit events on errors 🔧
- Fixed process exit handling to ensure proper cleanup 🧹

# Update System
- Implemented automatic update checking on application startup 🚀
- Added settings toggle for enabling/disabling startup update checks ⚙️

### Previous Releases in this Series

- **v0.7.3** (December 12, 2025) - Onboarding and Interface Tour
- **v0.7.2** (December 9, 2025)
- **v0.7.1** (December 8, 2025)
- **v0.7.0** (December 7, 2025) - Maestro CLI

---

## v0.6.x - Autorun Overhaul

**Latest: v0.6.1** | Released December 4, 2025

In this release...
- Added recursive subfolder support for Auto Run markdown files 🗂️
- Enhanced document tree display with expandable folder navigation 🌳
- Enabled creating documents in subfolders with path selection 📁
- Improved batch runner UI with inline progress bars and loop indicators 📊
- Fixed execution queue display bug for immediate command processing 🐛
- Added folder icons and better visual hierarchy for document browser 🎨
- Implemented dynamic task re-counting for batch run loop iterations 🔄
- Enhanced create document modal with location selector dropdown 📍
- Improved progress tracking with per-document completion visualization 📈
- Added support for nested folder structures in document management 🏗️

Plus the pre-release ALPHA...
- Template vars now set context in default autorun prompt 🚀
- Added Enter key support for queued message confirmation dialog ⌨️
- Kill process capability added to System Process Monitor 💀
- Toggle markdown rendering added to Cmd+K Quick Actions 📝
- Fixed cloudflared detection in packaged app environments 🔧
- Added debugging logs for process exit diagnostics 🐛
- Tab switcher shows last activity timestamps and filters by project 🕐
- Slash commands now fill text on Tab/Enter instead of executing ⚡
- Added GitHub Actions workflow for auto-assigning issues/PRs 🤖
- Graceful handling for playbooks with missing documents implemented ✨
- Added multi-document batch processing for Auto Run 🚀
- Introduced Git worktree support for parallel execution 🌳
- Created playbook system for saving run configurations 📚
- Implemented document reset-on-completion with loop mode 🔄
- Added drag-and-drop document reordering interface 🎯
- Built Auto Run folder selector with file management 📁
- Enhanced progress tracking with per-document metrics 📊
- Integrated PR creation after worktree completion 🔀
- Added undo/redo support in document editor ↩️
- Implemented auto-save with 5-second debounce 💾

### Previous Releases in this Series

- **v0.6.0** (December 4, 2025)

---

## v0.5.x

**Latest: v0.5.1** | Released December 2, 2025

### Changes

- Added "Made with Maestro" badge to README header 🎯
- Redesigned app icon with darker purple color scheme 🎨
- Created new SVG badge for project attribution 🏷️
- Added side-by-side image diff viewer for git changes 🖼️
- Enhanced confetti animation with realistic cannon-style bursts 🎊
- Fixed z-index layering for standing ovation overlay 📊
- Improved tab switcher to show all named sessions 🔍
- Enhanced batch synopsis prompts for cleaner summaries 📝
- Added binary file detection in git diff parser 🔧
- Implemented git file reading at specific refs 📁

### Previous Releases in this Series

- **v0.5.0** (December 2, 2025) - Tunnel Support

---

## v0.4.x

**Latest: v0.4.1** | Released December 2, 2025

### Changes

- Added Tab Switcher modal for quick navigation between AI tabs 🚀
- Implemented @ mention file completion for AI mode references 📁
- Added navigation history with back/forward through sessions and tabs ⏮️
- Introduced tab completion filters for branches, tags, and files 🌳
- Added unread tab indicators and filtering for better organization 📬
- Implemented token counting display with human-readable formatting 🔢
- Added markdown rendering toggle for AI responses in terminal 📝
- Removed built-in slash commands in favor of custom AI commands 🎯
- Added context menu for sessions with rename, bookmark, move options 🖱️
- Enhanced file preview with stats showing size, tokens, timestamps 📊
- Added token counting with js-tiktoken for file preview stats bar 🔢
- Implemented Tab Switcher modal for fuzzy-search navigation (Opt+Cmd+T) 🔍
- Added Save to History toggle (Cmd+S) for automatic work synopsis tracking 💾
- Enhanced tab completion with @ mentions for file references in AI prompts 📎
- Implemented navigation history with back/forward shortcuts (Cmd+Shift+,/.) 🔙
- Added git branches and tags to intelligent tab completion system 🌿
- Enhanced markdown rendering with syntax highlighting and toggle view 📝
- Added right-click context menus for session management and organization 🖱️
- Improved mobile app with better WebSocket reconnection and status badges 📱

### Previous Releases in this Series

- **v0.4.0** (December 1, 2025) - Achievements Unlocked

---

## v0.3.x

**Latest: v0.3.1** | Released November 30, 2025

### Changes

- Fixed tab handling requiring explicitly selected Claude session 🔧
- Added auto-scroll navigation for slash command list selection ⚡
- Implemented TTS audio feedback for toast notifications speak 🔊
- Fixed shortcut case sensitivity using lowercase key matching 🔤
- Added Cmd+Shift+J shortcut to jump to bottom instantly ⬇️
- Sorted shortcuts alphabetically in help modal for discovery 📑
- Display full commit message body in git log view 📝
- Added expand/collapse all buttons to process tree header 🌳
- Support synopsis process type in process tree parsing 🔍
- Renamed "No Group" to "UNGROUPED" for better clarity ✨

### Previous Releases in this Series

- **v0.3.0** (November 30, 2025) - Tab Support Release

---

## v0.2.x

**Latest: v0.2.3** | Released November 29, 2025

• Enhanced mobile web interface with session sync and history panel 📱
• Added ThinkingStatusPill showing real-time token counts and elapsed time ⏱️
• Implemented task count badges and session deduplication for batch runner 📊
• Added TTS stop control and improved voice synthesis compatibility 🔊
• Created image lightbox with navigation, clipboard, and delete features 🖼️
• Fixed UI bugs in search, auto-scroll, and sidebar interactions 🐛
• Added global Claude stats with streaming updates across projects 📈
• Improved markdown checkbox styling and collapsed palette hover UX ✨
• Enhanced scratchpad with search, image paste, and attachment support 🔍
• Added splash screen with logo and progress bar during startup 🎨

### Previous Releases in this Series

- **v0.2.2** (November 29, 2025)

---

## Downloading Releases

All releases are available on the [GitHub Releases page](https://github.com/RunMaestro/Maestro/releases).

Maestro is available for:
- **macOS** - Apple Silicon (arm64) and Intel (x64)
- **Windows** - x64
- **Linux** - x64 and arm64, AppImage, deb, and rpm packages
