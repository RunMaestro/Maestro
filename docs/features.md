---
title: Features
description: Explore Maestro's power features including Git Worktrees, Auto Run, Group Chat, and Remote Control.
icon: sparkles
---

## Power Features

<Note>
The Settings tab is called **Plugins** in v0.18.x and later. On **v0.17.4** and earlier it is called **Encore Features**.
</Note>

- 🌳 **[Git Worktrees](./git-worktrees)** - Run AI agents in parallel on isolated branches. Create worktree sub-agents from the git branch menu, each operating in their own directory. Work interactively in the main repo while sub-agents process tasks independently - then create PRs with one click. True parallel development without conflicts.
- 🤖 **[Auto Run & Playbooks](./autorun-playbooks)** - File-system-based task runner that processes markdown checklists through AI agents. Create Playbooks (collections of Auto Run documents) for repeatable workflows, run in loops, and track progress with full history. Each task gets its own AI session for clean conversation context.
- 🏪 **[Playbook Exchange](./playbook-exchange)** - Browse and import community-contributed playbooks directly into your Auto Run folder. Categories, search, and one-click import get you started with proven workflows for security audits, code reviews, documentation, and more.
- 🎵 **[Maestro Symphony](./symphony)** - Contribute to open source by donating AI tokens. Browse registered projects, select GitHub issues, and let Maestro clone, process Auto Run docs, and create PRs automatically. Distributed computing for AI-assisted development. _(Encore Feature - on by default; toggle in Settings > Plugins)_
- 💬 **[Group Chat](./group-chat)** - Delegate the moderating. You appoint one agent as moderator and hand it the question; it routes to the right agents, follows up when an answer is thin, and keeps going for as many rounds as it takes before returning a synthesis. The multi-turn collaboration is the point, and it is what an inline `@mention` cannot do.
- 🕸️ **[Agent Delegation](./agent-delegation)** - Let an agent consult or delegate to other agents on its own. Give each agent a roster of peers, per agent, per group, or per worktree family, bound the chain with a consultation budget, and read or edit the whole team on the Delegation Graph.
- 📣 **[Cross-Agent Mentions](./cross-agent-mentions)** - Type `@another-agent` in any chat to consult it inline. Maestro forwards the relevant slice of your conversation, runs the other agent in the background without blocking you, and streams its reply back attributed to who answered. Pick a group from the `@` picker to fan out to every member at once. Each mention is a single-turn consult and you stay the moderator, so reach for Group Chat when you want an agent to run the follow-ups instead.
- 🌐 **[Remote Control](./remote-control)** - Built-in web server with QR code access. Monitor and control all your agents from your phone. Supports local network access and remote tunneling via Cloudflare for access from anywhere (`maestro-cli live on --tunnel`). The browser gets the full app, including the whole **Settings -> Models** tab, System One (all but its keys) and dictation on your device's microphone over HTTPS; **Open in Default App** becomes **Download to This Client**, and a short list of features [stays in the desktop app](./remote-control#what-stays-in-the-desktop-app).
- 🔗 **[SSH Remote Execution](./ssh-remote-execution)** - Run AI agents on remote hosts via SSH. Leverage powerful cloud VMs, access tools not installed locally, or work with projects requiring specific environments - all while controlling everything from your local Maestro instance.
- 💻 **[Command Line Interface](./cli)** - Full CLI (`maestro-cli`) for headless operation. List agents/groups, run playbooks, manage settings and agent configs - all from the command line. Settings changes take effect instantly in the running app.
- 🚀 **Multi-Agent Management** - Run unlimited agents in parallel. Each agent has its own workspace, conversation history, and isolated context.
- 🔁 **[Switching Providers](./multi-provider#switching-providers)** - Move an agent to another provider in **Edit Agent -> Provider** or with `maestro-cli update-agent --provider`. Tabs keep their transcripts and start fresh on the new provider. Between Claude Code, Codex, and Grok you can opt in to **Convert memory and session history**, which carries conversations and project memory across, locally or on an SSH remote. A saved conversation you reopen keeps the provider it was recorded on.
- 📬 **[Message Queueing](./general-usage#message-queue)** - Queue messages while AI is busy; they're sent automatically when the agent becomes ready. Edit, copy, hold/resume, reorder, or remove anything still waiting. Never lose a thought.
- 🛡️ **[Agent Resilience](./agent-resilience)** - Providers fail; your turn does not have to. When a turn dies on `529 Overloaded` or a spent plan quota, Maestro resends the exact prompt on its own - backing off in seconds for a blip, or waiting for the real reset time it reads out of the error. One live status card in the transcript replaces the wall of error dialogs, and Auto Run batches resume themselves.
- 🔐 **[Global Environment Variables](./configuration#global-environment-variables)** - Configure environment variables once in Settings and they apply to all agent processes and terminal sessions. Perfect for API keys, proxy settings, and tool paths.

## Core Features

- 🔄 **Dual-Mode Sessions** - Each agent has both an AI Terminal and Command Terminal. Open a new terminal tab with `Cmd+J` / `Ctrl+J`, or jump to the nearest one with `Opt+Cmd+J` / `Alt+Ctrl+J`.
- ❗ **[Command Mode](./general-usage#command-mode)** - Press `!` in an empty chat composer and it becomes a command line. `git pull`, `ls`, `npm test` run in the agent's working directory (or on its SSH remote) and stream their output into the transcript, even while the agent is mid-turn. Full `Tab` completion over files, directories, git branches and tags, and your prior commands; `Esc` on an empty line hands the composer back to the agent.
- ⌨️ **[Keyboard-First Design](./keyboard-shortcuts)** - Full keyboard control with customizable shortcuts and [mastery tracking](./achievements) that rewards you for leveling up. `Cmd+K` / `Ctrl+K` quick actions, rapid agent switching, and focus management designed for flow state.
- 📋 **Session Discovery** - Automatically discovers and imports existing sessions from all supported providers, including conversations from before Maestro was installed. Browse, search, star, rename, and resume any session.
- 🔀 **Git Integration** - Automatic repo detection, branch display, diff viewer, commit logs, and git-aware file completion. Pull, push, switch branches, and open PRs from the header branch pill or by right-clicking an agent, with live command output. Work with git without leaving the app.
- 📁 **[File Explorer](./general-usage)** - Browse project files with syntax highlighting, markdown preview, image viewing, and CSV/TSV tables. Reference files in prompts with `@` mentions, or [chat with a document](./general-usage#chatting-with-a-document) from the round button in its preview (`Cmd+Shift+\` / `Ctrl+Shift+\`).
- ✏️ **[Image Annotator](./image-annotator)** - Mark up screenshots before sending them. Freehand strokes, rectangles, ellipses, arrows, and inline text labels with pressure-aware perfect-freehand rendering, plus a crop tool that keeps your annotations editable instead of flattening them. Save in place, copy to clipboard, or annotate Auto Run attachments directly.
- 🎧 **[Media Player](./media-player)** - Audio and video play in a small floating player you can drag anywhere, not a tab. Queue, playback speed, per-file resume, and a recently-played menu to jump back to anything you heard earlier. Keeps playing while you switch tabs and agents.
- 🕸️ **[Document Graph](./document-graph)** - Visualize markdown file relationships and wiki-link connections in an interactive graph. Navigate with keyboard shortcuts, adjust depth, and see how your documentation connects.
- 🗃️ **[File Formats](./file-formats)** - Maestro opens Parquet, JSON/JSONL, CSV/TSV, Markdown, Mermaid, HTML, images, and media each in a viewer built for it, several with their own filtering language. One page maps what opens as what, and what you can type at it.
- 🧮 **[Parquet Preview](./parquet-preview)** - Parquet files open as a live, filterable table with a schema rail. A typed query language (`ts >= now-7d and price > 100`) runs against the whole file, and Maestro skips the row groups it can prove cannot match - so a multi-gigabyte file filters instantly and never loads into memory.
- 📑 **[CSV and TSV Tables](./general-usage#csv-and-tsv-tables)** - Delimited files open as a sortable, searchable table instead of raw text. Double-click any row to flip it into a vertical field/value view that wraps long and multi-line values, with its own filter and arrow-key navigation between rows.
- 🔍 **[Powerful Output Filtering](./general-usage)** - Search and filter AI output with include/exclude modes, regex support, and per-response local filters.
- 🗂️ **[Cross-Tab Message Search](./general-usage#searching-message-history)** - Search message history across every open tab in an agent at once with `Opt+Cmd+F` / `Alt+Ctrl+F`. Results are grouped by tab with previews; pick one to jump straight to that message, highlighted in place.
- ⚡ **[Slash Commands](./slash-commands)** - Extensible command system with autocomplete. Create custom commands with template variables for your workflows. Includes bundled [Spec-Kit](./speckit-commands) for feature specifications and [OpenSpec](./openspec-commands) for change proposals.
- 💾 **Draft Auto-Save** - Never lose work. Drafts are automatically saved and restored per session.
- 🏷️ **[Automatic Tab Naming](./general-usage#automatic-tab-naming)** - Tabs are automatically named based on your first message. No more "New Session" clutter - each tab gets a descriptive, relevant name.
- 🪟 **[Tab Tiling](./general-usage#tiling-tabs)** - Split the Main Panel so several tabs are on screen at once: a chat above a terminal, a file beside the browser. Drag a tab onto an edge to tile it, or run **Tile New AI Chat / Browser / File / Terminal Below** from Quick Actions to create and place it in one step (`Ctrl+Cmd+T` / `B` / `F` / `J` do it directly). Resize with the dividers, move focus with `Ctrl+Cmd` arrows, and break the set apart whenever you want.
- 😴 **[Snooze Tabs](./general-usage#snoozing-tabs)** - Hide a tab until later and get it back with a notification you have to dismiss. Works on any tab, and on a whole tiled group. Say when in plain language (`2 weeks`, `next friday 3pm`, `aug 5`) or pick from a calendar, attach a note-to-self that becomes the reminder, and on an AI tab a prompt the agent runs the instant it returns. Park work you can't act on yet without closing it.
- 🔔 **Custom Notifications** - Execute any command when agents complete tasks, perfect for audio alerts, logging, or integration with your notification stack.
- 🎨 **[Beautiful Themes](https://github.com/RunMaestro/Maestro/blob/main/THEMES.md)** - 20 built-in themes across dark (Dracula, Monokai, Nord, Tokyo Night, Catppuccin Mocha, Gruvbox Dark), light (GitHub, Solarized, One Light, Gruvbox Light, Catppuccin Latte, Ayu Light), and vibe (Pedurple, Maestro's Choice, Maestro Hall, Dre Synth, Winamp) categories, plus a fully customizable theme builder.
- ⏱️ **[WakaTime Integration](./configuration#wakatime-integration)** - Automatic time tracking via WakaTime with optional per-file write activity tracking across all supported agents.
- 💰 **Cost Tracking** - Real-time token usage and cost tracking per session and globally.
- 📊 **[Usage Dashboard](./usage-dashboard)** - Comprehensive analytics for tracking AI usage patterns. View aggregated statistics, compare agent performance, analyze activity heatmaps, see what local models, System One and the token proxy did on the [Models](./usage-dashboard#models) tab (`maestro-cli stats models`), and export data to CSV. Access via `Opt+Cmd+U` / `Alt+Ctrl+U`. _(Encore Feature - on by default; toggle in Settings > Plugins)_
- 🎬 **[Director's Notes](./director-notes)** - Bird's-eye view of all agent activity in a unified timeline. Aggregate history from every agent, search and filter entries, and generate AI-powered synopses of recent work. Access via `Cmd+Shift+O` / `Ctrl+Shift+O`. _(Encore Feature - on by default; toggle in Settings > Plugins)_
- 🕘 **[Computer History](./computer-history)** - A local record of what you saw and typed across your other apps, so an agent can find "the error I had open" or "what I sent an hour ago". Nothing is uploaded, and password managers, private windows, and password fields are never read. Access via `Ctrl+Cmd+H` / `Ctrl+Win+H`. _(Encore Feature - off by default; enable in Settings > Plugins)_
- 🎼 **[Concerto](./concerto)** - Let agents compose live native views instead of walls of text: Movement panels on a resizable Concerto stage, plus always-on-top Cadenza HUD cards. Access via `Opt+Cmd+C` / `Alt+Ctrl+C`. _(Encore Feature - enable in Settings > Plugins)_
- 🎙️ **[A Cappella](./voice-mode)** - Talk to Maestro. Speak a request, have the Conductor route it to the right agent and tab, and hear the reply read back. Speech can stay on your machine with local models, a wake word starts a session hands-free, and a paired phone can be the microphone. Access via `Opt+Cmd+V` / `Win+Alt+V` (Conductor) or `Opt+Cmd+A` / `Win+Alt+A` (the current agent), or `maestro-cli voice start`. Desktop app only. _(Encore Feature, Beta - enable in Settings > Plugins)_
- 🧠 **[Local Models](./local-models#models)** - Run models on your own computer for Maestro's background work, search by meaning, speech, and as the model behind an agent. **Settings -> Models -> Library** lists every model with what it is good at, what uses it, and whether it **Fits**, is **Tight**, or is **Too large** for this computer. Download, pause, verify, and remove each one, and add a GGUF text model from Hugging Face. Nothing downloads until you press **Download** (`maestro-cli models install <model-id>`). Open it with **Open Models Settings** in Quick Actions or `maestro-cli open settings --tab models`. Works in the browser, where downloads land on the computer running Maestro. Not an Encore Feature.
- 🔌 **[Model sources](./local-models#endpoints)** - Use a model server you run (Ollama, LM Studio, or any OpenAI-compatible URL), or let Maestro serve your downloaded models to agent harnesses with its own [model server](./local-models#model-server) (llama.cpp's `llama-server`). Both live on **Settings -> Models -> Sources**. Add an endpoint or press **Detect local servers** (`maestro-cli models endpoints add --kind ollama`, `maestro-cli models endpoints detect`); install the hosting engine and press **Start** (`maestro-cli models server start`). The server never starts on its own, listens on this machine only by default, and needs its key in both modes. Not an Encore Feature.
- ✍️ **[Dictation](./local-models#dictation)** - Speak into any text box without starting a voice session: the chat composer, the group chat composer, and every editable markdown editor. Tap the microphone to start and stop, or hold it and speak. Transcription runs on a local speech model or an endpoint you run, assigned in **Settings -> Models -> System One** (`maestro-cli models assign dictation local:<model-id>`). Bind **Dictate into Text Box** in **Settings -> Shortcuts** to dictate from the keyboard. Works in the browser over HTTPS. Not an Encore Feature; off until you assign a model.
- 🔎 **[Semantic Search](./local-models#semantic-search)** - Find History entries, Director's Notes, and tab transcripts by meaning rather than exact words. Assign an embedding model to **Semantic search** in **Settings -> Models -> System One** (`maestro-cli models assign semantic-search local:bge-small-en-v1.5`), and the History filter and **Search Messages (All Agent Tabs)** gain a **Semantic** toggle. The index builds in the background; the **Semantic index** card on the same panel shows its progress and disk use, and lets you explore or clear it (`maestro-cli models index`). Search from the command line with `maestro-cli search "<query>" --semantic`. Works in the browser. Not an Encore Feature; off until you assign a model.
- 📣 **[Spoken Notices](./local-models#spoken-notices)** - Hear one line aloud when an agent finishes a turn, such as "Backend finished", on the computer running Maestro with a local voice. Turn it on in **Settings -> Notifications -> Speak When an Agent Finishes** (**Off**, **When Maestro is not focused**, or **Always**), or with `maestro-cli settings set spokenNotices always`. Assign a model to **Spoken notices** in **Settings -> Models -> System Two** to add a short summary of what the agent did. Nothing is spoken while a voice session is live. Works with A Cappella switched off; not an Encore Feature.
- 🧹 **[Housekeeping tasks](./local-models#assignments)** - Choose what runs Maestro's small background jobs: tab naming, summaries, AI command mode, pull request drafts (**Draft with local model** in Create Pull Request), Tab Cleanup Suggestions, the [Cue gate and prompt-injection screen](./maestro-cue-advanced#gating-with-a-local-model), the secret screen before a gist, feedback, or a support package leaves the computer, and [Computer History digests](./computer-history#digests-optional). Depending on the task, it takes **Off**, a local model, an endpoint you run, the shared **Utility source**, or System One, set on **Settings -> Models -> System One** and **System Two** (`maestro-cli models assign <task> <source>`, `maestro-cli models status`). A task whose model cannot run says why and is never moved to another model. Not an Encore Feature.
- ⚖️ **[System One](./local-models#system-one)** - Calibrated, typed judgments (a yes or no with a probability, one option of several, or a place on a rubric) for the housekeeping tasks that decide something, and for agents. Choose the engine on **Settings -> Models -> System One**: **Jev (TypeSafe cloud)**, an **OpenJev** server you run, or **Local judge, not calibrated** (a local model answers as the judge). It is **Off** until you choose, and **Test** proves the engine with a fixed sentence (`maestro-cli s1 set engine jev-cloud`, `maestro-cli s1 test`). Agents ask it with `maestro-cli s1` under a daily budget once the engine has passed its Test, and the **Decision ledger** keeps what each run decided for 30 days (`maestro-cli s1 ledger`). Works in the browser, except that engine keys are entered only on the computer running Maestro. Not an Encore Feature.
- 🎯 **[Model source, Tiers, and Auto](./local-models#model-source)** - Choose the model behind each agent. **Model source**, on the **Models** tab of Edit Agent, New Agent, and Group Settings, keeps the agent's harness and runs its model on a Local Models source: the Maestro model server, or a server you run. Claude Code, Codex, Copilot CLI, and OpenCode support it, and **Test** sends one short read-only turn through the real harness (`maestro-cli update-agent <agent-id> --model-source <source id>:<model>`, `maestro-cli agent test-run-on <agent-id>`). **Tiers** set which model a `low`, `medium`, or `high` task launches on, the level an Auto Run `MAESTRO:MODEL` marker or a Cue subscription asks for: per agent on the same tab, or per harness in **Settings -> Models -> System Two -> Tier defaults** (`maestro-cli update-agent <agent-id> --tier low=<target>`, `maestro-cli models tiers`). The **Auto** model lets the router you assign to **Model routing** in **Settings -> Models -> System One** pick the tier and effort of each turn (`maestro-cli update-agent <agent-id> --model auto`, `maestro-cli s1 route "<prompt>"`). Works in the browser. Not an Encore Feature.
- 🪝 **[Gateway and the token proxy](./local-models#gateway)** - Send an agent's provider traffic through a proxy: Headroom, LiteLLM, or Maestro's own. Set a **Local Models Gateway** URL per agent on the **Models** tab of Edit Agent, New Agent, or Group Settings, or in **Settings -> Models -> Gateway** (`maestro-cli update-agent <agent-id> --gateway-url <url>`). The **[Maestro token proxy](./local-models#the-maestro-proxy)** runs on this computer: **Passthrough (count only)** counts what each request carried, and **Compress tool results** or **Compress early** shortens large tool results and keeps every original on disk (`maestro-cli update-agent <agent-id> --proxy-mode compress`). The **Maestro proxy default** covers every agent, and the table lists only the agents that override it (`maestro-cli settings set defaultTokenProxyMode <mode>`). The usage card shows requests, tokens saved and what the provider counted (`maestro-cli models proxy status`). A Claude Code agent on the proxy can send its **[Background requests](./local-models#background-requests)** to a local model (`--background-requests <source id>:<model>`). Works in the browser; the proxy listens on the computer running Maestro. Not an Encore Feature.
- 🏆 **[Achievements](./achievements)** - Level up from Apprentice to Titan of the Baton based on cumulative Auto Run time. 11 conductor-themed ranks to unlock.
- 💬 **[Conversational Feedback](./feedback)** - Submit bug reports and feature requests through an AI-guided conversation. The agent asks clarifying questions, runs read-only diagnostics on your machine so you do not have to gather them yourself, checks for duplicate issues, and creates a well-structured GitHub issue - no forms to fill out.

> **Note**: Maestro currently supports Claude Code, Codex (OpenAI), and OpenCode as fully-integrated providers, plus Factory Droid, Copilot-CLI, Hermes (Nous Research), Pi, Qwen3 Coder, and Oh My Pi in beta. Support for additional providers (Gemini CLI) is planned for future releases based on community demand.

## Groups

A group collects agents in the Left Bar. It also holds a **profile**: the settings a new agent in that group starts with. You edit the profile in **Group Settings**, which is the [Edit Agent](./general-usage#editing-agents) form with one extra field (the pill label) and a different job. Edit Agent changes one agent. Group Settings changes what the next agent in the group looks like. Its **Lifecycle** tab also holds prompts the group runs itself when an agent joins or leaves (see [Onboarding and Offboarding](#onboarding-and-offboarding)).

The modal has the same tabs as Edit Agent: **General**, **Provider**, **Models**, **Peers**, and **SSH**, plus a **Lifecycle** tab of its own (see [Onboarding and Offboarding](#onboarding-and-offboarding)). It is resizable and remembers its size. Every field is optional. A blank field means "use the Maestro default", so a profile can set one value and leave the rest alone.

### The Profile Is Copied, Not Inherited

The profile is **copy-at-create**. When you add an agent to the group, the New Agent form opens with the profile already filled in, and you can change any of it before you create the agent. After that the agent owns its settings.

- Nothing in the profile is read while an agent runs. It is not a layer in any precedence chain.
- Moving an existing agent into the group does not change that agent.
- Editing the profile does not change agents already in the group, unless you [publish](#publishing-a-save-to-existing-agents) the change.

The motivating case is a Claude config directory. Give the **Work** group `CLAUDE_CONFIG_DIR=~/.claude-work` under **Provider > Environment variables** and give **Personal** a different directory. Every Claude Code agent you create in **Work** starts on the work account, and you never have to remember to set it.

### Pre-Filled From

When the New Agent form is seeded from a group, a banner at the top reads **Pre-filled from** and the group's name. It also tells you:

- when the group's SSH remote no longer exists, so the form runs locally;
- which defaults are set when the agent is created, because the form has no control for them (tier targets, the token proxy mode, background requests, the System One opt-out), so you change them afterward in Edit Agent;
- which defaults were **not** pre-filled, each with its reason.

The group name in the banner is a button that opens that group's Group Settings. The New Agent form closes first, and what you typed in it is lost.

### Three Ways In

| Where                | How                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------- |
| **Left Bar**         | Right-click the group header, then **Group Settings...**                              |
| **Quick Actions**    | `Cmd+K` / `Ctrl+K`, then **Group Settings**. It acts on the group of the active agent |
| **New Agent banner** | Click the group name in the **Pre-filled from** banner                                |
| **CLI**              | `maestro-cli open group-settings --group <group-id>`                                  |

A group Maestro made for a git worktree family has no Group Settings, because its agents are made by **Create Worktree**, which copies the parent agent and never opens the New Agent form. From a terminal, use [`maestro-cli group-settings` and `update-group-settings`](./cli#group-settings).

### Group Pill Label

The **Group Pill Label** field on the General tab sets the text of the small badge drawn beside a group's bookmarked agents in the Left Bar.

- Leave it blank and Maestro abbreviates the group name. The field shows the abbreviation as its placeholder.
- A label is at most 12 characters.
- The full group name still appears on hover.
- It is about the group, not about its agents. It is never copied into a new agent and never published to existing ones, and **Clear defaults** leaves it alone.

The badge is not drawn at all while **Show group label on bookmarked agents** is off in **Settings -> Display**. While **Show full group label on bookmarked agents** is on, the badge shows the full name instead of your label. Group Settings says so under the field and links to the setting.

### Publishing a Save to Existing Agents

If you save a change and the group already has agents that could receive it, Maestro asks **Publish to existing agents?** before it saves. The dialog names what you changed and lists the group's agents.

| Button                                                                             | What it does                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Publish to all N agents** (**Publish to 1 agent**, **Publish to X of N agents**) | Saves the profile and writes this save's change into each agent that can receive it. The label counts the agents the change reaches; **X of N** means some agents cannot receive it, such as agents on another provider for a model change |
| **New agents only**                                                                | Saves the profile and leaves every existing agent as it is. It has the focus, so `Enter` is the safe choice                                                                                                                                |
| **Cancel** / `Esc`                                                                 | Abandons the save. The form keeps what you typed                                                                                                                                                                                           |

What a publish writes:

- **Only the fields changed in that save.** A profile that has held a model for a week does not stamp it over agents you have since tuned by hand.
- **Never the provider, the working directory, or the SSH remote.** Each one moves an agent somewhere its conversations are not, so a change to one of them is for new agents only. The dialog lists what was not published.
- **Environment variables merge by key.** A key the profile never named stays as the agent had it.
- **List fields replace.** Additional directories and peer rows overwrite the agent's own list, and the dialog names them because they are the one lossy case.
- **Provider-specific values** (model, effort, custom path, and the like) go only to agents on that provider.
- **Direct members only.** Agents in a nested child group are not reached.
- **A turn that is running** finishes on its current settings.

The publish ends with a toast, **Published to N agents**, and that toast is the **Undo**: click it to put back the prior value of every field the publish changed. The Undo lives only on the toast, only for this app session, and the dialog does not offer a second chance. The group's profile is left as saved, so the result is the same as choosing **New agents only**.

**Clear defaults** (bottom left of the modal) removes every default the group holds after a confirmation. It does not publish anything.

### Onboarding and Offboarding

The **Lifecycle** tab holds two prompts that the group runs on its own:

- **Onboarding** runs once when an agent joins the group: you create an agent in it, or you create a worktree agent under one of its agents.
- **Offboarding** runs once before an agent leaves the group: you remove one of those agents.

Use them for setup and teardown that a provider can do but a shell script cannot judge: copy an env file and install dependencies, register a preview environment, stop servers, drop a branch database, push unpushed work to a backup branch.

Unlike the rest of Group Settings, these prompts are **not copied into agents**. Maestro reads them when the event happens, so an edit applies to the next agent that joins or leaves. **Clear defaults** does not remove them.

| Setting        | What it does                                                                                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **On / off**   | Off keeps the prompt but runs nothing                                                                                                                                                |
| **When**       | Which agents fire it: **Agent created** / **Worktree created** (Onboarding), **Agent removed** / **Worktree removed** (Offboarding)                                                  |
| **Runs in**    | **The new agent** or **The leaving agent** runs the prompt itself. **Another agent** hands it to an agent you choose, which is how you tear down for an agent that can no longer run |
| **Tab**        | The name of the tab the prompt runs in. A new agent's Onboarding takes over its untouched first tab instead of opening a second one                                                  |
| **Tier**       | **Default** runs on the agent's own model. **Low**, **Medium**, or **High** runs on that [tier's target](./local-models#model-source)                                                |
| **Time limit** | Offboarding only. Removal waits up to this many minutes (default 5) for the turn, then removes the agent anyway                                                                      |

The prompt can use every [template variable](./prompt-customization#template-variables), and they describe the agent joining or leaving even when another agent runs the prompt. Three more are available: `{{LIFECYCLE_EVENT}}` (`agent-created`, `worktree-created`, `agent-removed`, or `worktree-removed`), `{{PARENT_AGENT_NAME}}`, and `{{PARENT_PATH}}` (a worktree agent's parent, empty for a plain agent).

The prompt runs in the background, in its own tab, and never moves your view. When you remove an agent whose group has Offboarding on, a dialog shows the turn's latest output and how long removal will still wait. **Remove now, skip Offboarding** removes the agent at once, **View tab** takes you to the turn, and closing the dialog keeps waiting in the background.

**Run now on an agent...** runs a prompt as typed, without saving, on one agent of the group. An Offboarding run here removes nothing.

Moving an agent into or out of the group does not run either prompt. From a terminal, set the prompts with `maestro-cli update-group-settings <group> --onboarding on --onboarding-prompt @setup.md` and run one with `maestro-cli run-group-lifecycle <group> onboarding --agent <agent>` (see [Group Settings](./cli#group-settings)).
