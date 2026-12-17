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

## v1.0.x - Security Release

**Latest: v1.0.6** | Released December 17, 2026

# 1.0.6 Highlights

🔒 **Web Login now answers only to your desktop, and updates come only from Maestro's own releases.** If you share Maestro over Web Login, a signed-in browser could switch the sign-in off for everyone after it, and the updater would follow a crafted release name to files outside Maestro's repository. Both are closed: only the desktop app and `maestro-cli` can turn Web Login on or off, and the updater accepts nothing but a real Maestro release. Every path needed a browser that had already signed in, so update at your convenience. Thanks to [Qedix by Qohere](https://qedix.qohere.ai) ([@qedix](https://github.com/qedix)) for the private report; details are in [GHSA-q974-v6m6-26gp](https://github.com/RunMaestro/Maestro/security/advisories/GHSA-q974-v6m6-26gp).

📡 **Remote Control keeps one address, even across restarts.** Turn on **Stable Link** in the LIVE panel and you get one free link through runmaestro.ai that follows your tunnel to its new address every time, with no Cloudflare account or domain. Save it to the Home Screen on an iPad or iPhone once and it keeps working. Prefer your own hostname? Point Remote Control at your own Cloudflare tunnel under **Use your own domain**. And if Remote Control was on when you quit or updated, it now comes back with Live mode instead of showing as off.

✂️ **Cmd+D edits every match at once, in every text field** (Ctrl+D on Windows and Linux). Press it to select the word under the cursor, again to add the next match, then type to change them all together; Cmd+Shift+D adds the previous match. It works in the message box, Group Chat, the Prompt Composer, Auto Run and Memory documents, the file editor, and every field in Settings, Cue, and the wizards. Without a selection, Cmd+Shift+D still opens the Git diff.

✏️ **Every unsent draft, across every agent, in one place.** **Draft Messages** (main menu or the command palette) lists the text you left typed in any tab. Edit a draft inline, pick several, and send or delete them together after one confirmation. Bind it a shortcut in Settings > Shortcuts, or drive it with `maestro-cli drafts list | edit | send | delete`.

📱 **Maestro on a tablet feels like an app.** Swipe in from a screen edge to open the Left Bar or Right Bar at any width, and swipe an open panel back to close it. Swipe left and right to page image lightboxes, History details, table rows, calendar months, tour steps, and the media queue. Panel widths and modal sizes you set in a browser now stay with that device instead of fighting the desktop's, the Right Bar grip works on an iPad, and an upright iPad opens one side panel at a time.

## Also in 1.0.6

- 🔑 **Signing in to Codex again no longer signs you out.** When a Codex run failed on sign-in (for example a Cue run that started while you were signed out), the re-auth dialog started a new login at once, and that login deleted the sign-in you had just made. Maestro now checks first: if your Codex account is already signed in, no login starts and **Resume** re-runs what failed.
- 📏 **The tab bar shows where you are when tabs overflow.** A thin accent line along the bottom of the tab strip spans the visible part and sits where the view sits, so a gap at either end tells you tabs are hidden on that side. Before, tabs just slid out of sight under the search and + buttons with no sign they were there.
- 🚪 **Closing the main window asks first while agents are working.** Closing it stops every running agent (on macOS too, even though the app stays in the dock), so it now shows the same busy-agent confirmation as quitting. A new switch, Settings > General > **Quit Confirmation**, turns the dialog off if you would rather quit at once.
- 🪟 **Modals keep the size you gave them.** Shrinking the Maestro window used to save the squeezed size of any open resizable modal, so it stayed small after the window grew back. Now only dragging a modal's edge saves its size.
- 🛡️ **Claude's cyber-safeguard refusals are no longer silent.** When Claude refuses a request on cyber-safety grounds, the turn now shows a notice that says so, with your account's Cyber Verification Program status as Claude reported it and the link to apply. Before, the turn just stopped with no reply.
- 🟤 **Maesbro, a new dark theme.** Warm espresso browns with a copper accent, plus a matching Maesbro font preset (Avenir Next, Charter, SF Mono) in Settings > Display.
- ⏸️ **Suspend and resume whole Cue pipelines.** The Pipeline List has a Suspend / Resume button on each row, can group pipelines by owning agent or Left Bar group, and each group has Suspend all / Resume all. A suspended pipeline keeps its settings and shows as Suspended. `maestro-cli cue suspend` and `cue resume` take pipeline names, `--agent`, or `--group`, and work with the app closed.
- 🧠 **Maestro no longer runs out of memory at launch or on send in a big repo.** Each agent run recorded every changed file and the full prompt, so a few runs over a large or generated tree could grow the run history to hundreds of MB and crash Maestro on startup or when you sent a message. Entries are now capped, oversized history is shrunk once at launch, and prompts sent from `maestro-cli` have secrets redacted like the desktop's.
- ⌨️ **Cmd+Shift+[ and ] switch tabs in every tabbed window, on every platform.** On Windows and Linux, Ctrl+Shift+[ / ] did nothing in Settings, Cue, Symphony, the Marketplace, the Usage Dashboard, Auto Run, and the wizard, and the Execution Queue's Current Agent / All Agents toggle had stopped responding. They all work now, the Agent Run Dashboard, Pianola, Merge Session, and File Search gained the shortcut, and a window opened on top takes the keys until it closes.
- 👕 **Maestro's links in one row, plus the swag shop.** Settings > About now has pills for the website, Discord, docs, privacy policy, and the new swag shop, matching the About modal icons. Each link shows what it opens on hover, the swag shop has its own command palette entry, and the Standing Ovation modal has a swag button beside Share and Leaderboard.
- 💲 **Cost totals are corrected.** Codex counted reasoning tokens twice, overstating output tokens and cost, and counted some usage updates twice. Claude session costs cached under the old one-hour cache-write pricing are recalculated too.
- ⚡ **No more stalls after a crash.** Relaunching right after a crash used to freeze Maestro for several seconds at startup, and again on the next agent start, while it waited out a stale lock. It now sees the old process is gone and carries on.
- 📝 **Maestro keeps a log file on macOS and Linux too.** It used to be on only on Windows, so a crash elsewhere left nothing to diagnose after relaunch. Logs are kept for 7 days.
- ⭐ **Starred Sessions stay in the Left Bar under the unread filter** when **Show starred tabs when filtering by unread** is on. Before, that setting only kept starred tabs in the tab strip and the whole section vanished; arrow keys and agent cycling now follow it too.
- 🧭 **The keyboard now goes where the unread filter shows.** Arrow keys no longer land on hidden agents or bookmarks and no longer skip visible group chats, snoozing or closing a tab never lands you on a hidden one, Opt+Cmd+number slots no longer count a hidden Bookmarks section, and the collapsed Left Bar keeps a folded parent visible when its worktree is the active agent.
- 🧩 **Cue says why it is off.** If a Release Candidate upgraded Cue's database and you went back to stable, Cue used to look on with nothing running. The Cue dashboard and `maestro-cli cue status` now explain why and what to do, and your newer data is left alone. `maestro-cli cue list` also no longer stalls the app on a large Cue history.
- 🔐 **Codex agents get a Cyber Access setting.** New Agent and Edit Agent offer Codex default, Standard, Daybreak Blue, and Daybreak Red (also `--cyber-access-program` on `maestro-cli create-agent` and `update-agent`). Model pickers hide models that cannot run with your choice, warnings name the cause and the fix, and access refusals no longer tell you to sign in again.
- ℹ️ **About Maestro in the macOS app menu opens Maestro's own About window** instead of the generic Electron panel.
- 🔙 **Back and forward in a file preview render markdown again.** Going back to a markdown file from a linked text file showed it as plain text; it now renders as markdown.
- 💊 **Queued message cards stay readable when narrow.** The model and effort pills now step aside, then drop one at a time, instead of the Force Send button and icons painting over them, in the chat's queue and in the Execution Queue.
- 📂 **Huge Auto Run folders stay responsive.** A folder with more than 1,000 documents lists the first 1,000 and shows a warning explaining why the rest are missing, instead of reading every file back on each refresh.
- 🔌 **A failed SSH check no longer marks a provider as not installed.** When the remote check itself fails (a host key problem, a missing shell), Maestro reports that error instead of claiming the CLI is missing, and refresh diagnostics show the PATH and lookup that detection really used.
- 🐧 **Linux package updates explain themselves when they cannot get root.** Instead of "Command sudo exited with code 1", Maestro says why, where the downloaded package is, and the command to install it by hand.
- 🐚 **Agents can run a shell command in your chat from `maestro-cli`.** `dispatch --shell` runs it in an AI tab as the same command card you get from `!` mode, `shell read` returns the output and exit code (`--wait` blocks until it ends), and `shell stop` is the card's Stop button. A background run does not move your view or scroll position.
- 🧹 **OpenCode agents share one background server.** Each OpenCode tab used to start its own server and keep it running until you quit; tabs with the same configuration now share one.
- ⏳ **Quit when idle can leave Auto Runs to resume.** With **Resume Auto Runs** checked, Quit when idle now waits only for agent replies, terminal tasks, Cue runs, and group chats, then saves your Auto Runs and quits; they pick up where they left off on the next launch. Unchecked, it still waits for every Auto Run to finish. The dialog explains each choice and the status pill says which wait is armed.
- 💬 **The message box toolbar wraps instead of overlapping.** In a narrow main panel, the model and effort pills no longer paint under the History and Full Access toggles; the toggles move to a second line.
- 🔎 **The Plugins filter shows only categories with something in them**, and each pill shows how many extensions it holds under your current search.

### Previous Releases in this Series

- **v1.0.5** (December 12, 2026) - Margin Notes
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

---

## Downloading Releases

All releases are available on the [GitHub Releases page](https://github.com/RunMaestro/Maestro/releases).

Maestro is available for:
- **macOS** - Apple Silicon (arm64) and Intel (x64)
- **Windows** - x64
- **Linux** - x64 and arm64, AppImage, deb, and rpm packages
