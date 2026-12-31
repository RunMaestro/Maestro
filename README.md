# Maestro

<div align="center">

[![Made with Maestro](docs/assets/made-with-maestro.svg)](https://github.com/RunMaestro/Maestro)
[![Discord](https://img.shields.io/badge/Discord-Join%20Us-5865F2?logo=discord&logoColor=white)](https://runmaestro.ai/discord)
[![User Docs](https://img.shields.io/badge/Docs-Usage%20%26%20Documentation-blue?logo=readthedocs&logoColor=white)](https://docs.runmaestro.ai/)

<a href="https://trendshift.io/repositories/21112" target="_blank"><img src="https://trendshift.io/api/badge/repositories/21112" alt="RunMaestro%2FMaestro | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>

**Don't pick an AI. Conduct them all.**

Run Claude Code, Codex, OpenCode, and more side by side, from one keyboard-first app.

</div>

Maestro is an open-source **agentic development environment (ADE)** and **agent orchestration command center** for macOS, Windows, and Linux. Run a fleet of coding agents in parallel, each in its own workspace or git worktree, on the subscriptions you already have. It is mission control for hackers who juggle many projects at once, live on the keyboard, and rarely touch the mouse.

Collaborate with AI to create detailed specification documents, then let Auto Run execute them automatically, each task in a fresh session with clean context. Allowing for long-running unattended sessions, my current record is over 61 hours of continuous runtime.

Run multiple agents in parallel with a Linear/Superhuman-level responsive interface. Currently supporting **Claude Code**, **OpenAI Codex**, **OpenCode**, **Factory Droid**, **Copilot-CLI** (beta), **Qwen3 Coder** (beta), and **Oh My Pi** (beta) with plans for additional agentic coding tools (Gemini CLI) based on user demand.

> **How It Works:** Maestro is a pass-through to your AI provider. Whatever MCP tools, skills, permissions, or authentication you have configured in Claude Code, Codex, or OpenCode works identically in Maestro. The only difference is we're not running interactively - each task gets a prompt and returns a response, whether it's a new session or resuming a prior one.

<div align="center">
  <a href="https://youtu.be/iU8pHkcYzCo">
    <img src="https://runmaestro.ai/assets/demo-thumbnail.png"
         alt="Maestro Video Thumbnail"
         width="650" />
  </a>

  <div>
    <a href="https://youtu.be/iU8pHkcYzCo">~1m Intro Video</a>
    &nbsp;|&nbsp;
    <a href="https://youtu.be/-4OPNS0TPpk">~27m Walkthrough and Demo</a>
    &nbsp;|&nbsp;
    <a href="https://youtu.be/OqvQzAJoylI">~6m Onboarding Demo</a>
  </div>
</div>

## Features

### Power Features

- 🌳 **[Git Worktrees](https://docs.runmaestro.ai/git-worktrees)** - Run AI agents in parallel on isolated branches. Create worktree sub-agents from the git branch menu, each operating in their own directory. Work interactively in the main repo while sub-agents process tasks independently - then create PRs with one click. True parallel development without conflicts.
- 🤖 **[Auto Run & Playbooks](https://docs.runmaestro.ai/autorun-playbooks)** - File-system-based task runner that batch-processes markdown checklists (Spec-Driven) or pursues a free-text objective (Goal-Driven) through AI agents. Create playbooks for repeatable workflows, run in loops, and track progress with full history. Each task gets its own AI session for clean conversation context, and you can open the live Thought Stream to watch the agent's reasoning as it works.
- 💬 **[Group Chat](https://docs.runmaestro.ai/group-chat)** - Delegate the moderating. You appoint one agent as moderator and hand it the question; it routes to the right agents, follows up when an answer is thin, and keeps going for as many rounds as it takes before returning a synthesis. The multi-turn collaboration is the point, and it is what an inline `@mention` cannot do.
- 📣 **[Cross-Agent Mentions](https://docs.runmaestro.ai/cross-agent-mentions)** - Type `@another-agent` in any chat to consult it inline. Maestro forwards the relevant slice of your conversation, runs the other agent in the background without blocking you, and streams its reply back attributed to who answered. Each mention is a single-turn consult and you stay the moderator, so reach for Group Chat when you want an agent to run the follow-ups instead.
- 🌐 **[Mobile Remote Control](https://docs.runmaestro.ai/remote-access)** - Built-in web server with QR code access. Monitor and control all your agents from your phone. Supports local network access and remote tunneling via Cloudflare for access from anywhere. The browser tab title counts agents awaiting input, including background agents after reload or reconnect.
- 💻 **[Command Line Interface](https://docs.runmaestro.ai/cli)** - Full CLI (`maestro-cli`) for headless operation. List agents/groups, run playbooks from cron jobs or CI/CD pipelines, with human-readable or JSONL output for scripting. `timeline` and `timeline show` default to the calling agent; use `--agent <id>` for a specific agent or `--global` for fleet context. Outside an agent process, one of those scope flags is required.
- 🚀 **Multi-Agent Management** - Run unlimited agents and terminal sessions in parallel. Each agent has its own workspace, conversation history, and isolated context.
- 📬 **Message Queueing** - Queue messages while AI is busy; they're sent automatically when the agent becomes ready. Never lose a thought.
- 🛡️ **[Agent Resilience](https://docs.runmaestro.ai/agent-resilience)** - Providers fail; your turn does not have to. When a turn dies on `529 Overloaded` or a spent plan quota, Maestro resends the exact prompt on its own, backing off in seconds for a blip or waiting for the real reset time it reads out of the error. One live status card replaces the wall of error dialogs, Auto Run batches resume themselves, and an agent can optionally fail over to a backup endpoint instead of waiting out the window.

### Core Features

- 🔎 **Semantic Index** - Find past work by meaning across History, archived Director's Notes, and tab transcripts. In Settings > Models > System One, inspect disk usage, browse indexed sources by model and source type, or clear the cached vectors. Clearing keeps the original records; automatic indexing can rebuild the cache while Semantic search remains assigned a model.
- 🔄 **Dual-Mode Sessions** - Each agent has both an AI Terminal and Command Terminal. Open a new terminal tab with `Cmd+J`, or jump to the nearest one with `Opt+Cmd+J`.
- ⌨️ **[Keyboard-First Design](https://docs.runmaestro.ai/keyboard-shortcuts)** - Full keyboard control with customizable shortcuts and [mastery tracking](https://docs.runmaestro.ai/keyboard-shortcuts#keyboard-mastery) that rewards you for leveling up. `Cmd+K` quick actions, rapid agent switching, and focus management designed for flow state.
- 📋 **Session Discovery** - Automatically discovers and imports existing sessions from all supported providers, including conversations from before Maestro was installed. Browse, search, star, rename, and resume any session.
- 🔀 **Git Integration** - Automatic repo detection, branch display, diff viewer, commit logs, and git-aware file completion. Work with git without leaving the app.
- 📁 **[File Explorer](https://docs.runmaestro.ai/general-usage#file-explorer-and-preview)** - Browse project files with syntax highlighting, markdown preview, and image viewing. Reference files in prompts with `@` mentions. Chat about a document from its preview using text or the embedded microphone, attach images, and restore earlier conversations about that file. The chat shows queue, progress, and input-request status, grows with the conversation, and remembers your chosen width and height. Drag its top or right edge to resize; double-click a resize handle to restore automatic sizing.
- 🗃️ **[File Formats](https://docs.runmaestro.ai/file-formats)** - Data files open in a viewer built for them, several with their own filtering language: jq over JSON and JSONL, sortable filtered tables for CSV and TSV, rendered Mermaid diagrams, a full-window pan and zoom view for any diagram or image, and audio and video in a floating player.
- 🧮 **[Parquet Preview](https://docs.runmaestro.ai/parquet-preview)** - Parquet files open as a live, filterable table with a schema rail. A typed query language (`ts >= now-7d and price > 100`) runs against the whole file while Maestro skips the row groups it can prove cannot match, so a multi-gigabyte file filters instantly and never loads into memory.
- 🔍 **[Powerful Output Filtering](https://docs.runmaestro.ai/general-usage#output-filtering)** - Search and filter AI output with include/exclude modes, regex support, and per-response local filters.
- ⚡ **[Slash Commands](https://docs.runmaestro.ai/slash-commands)** - Extensible command system with autocomplete. Create custom commands with template variables for your workflows.
- 💾 **Draft Auto-Save** - Never lose work. Drafts are automatically saved and restored per session.
- 🔊 **Speakable Notifications** - Audio alerts with text-to-speech announcements when agents complete tasks.
- 🎨 **[Beautiful Themes](THEMES.md)** - 12 themes including Dracula, Monokai, Nord, Tokyo Night, GitHub Light, and more.
- 💰 **Cost Tracking** - Real-time token usage and cost tracking per session and globally.
- 🏆 **[Achievements](https://docs.runmaestro.ai/achievements)** - Level up from Apprentice to Titan of the Baton based on cumulative Auto Run time. 11 conductor-themed ranks to unlock.

### Analytics & Visualization

- 📊 **Usage Dashboard** - Comprehensive analytics for tracking AI usage patterns across all sessions. View aggregated statistics with multiple time ranges (day, week, month, year, all time), compare agent performance, analyze user vs. Auto Run activity distribution, and explore activity heatmaps. Fuzzy-filter your agents, then click any one to drill into its stats and see the breakdown per AI tab, or jump straight from there to the agent itself or its settings. Includes CSV export, real-time updates, and configurable colorblind-friendly palettes. Access via `Opt+Cmd+U` (macOS) / `Alt+Ctrl+U` (Windows/Linux) or the Command K menu.
- 🕸️ **Document Graph** - Visual knowledge graph of your markdown documentation. Automatically discovers internal `[[wiki-links]]` and `[markdown](links)`, visualizes document relationships with interactive nodes and edges. Toggle between force-directed and hierarchical layouts, search/filter documents, navigate via keyboard, and track external link references. Includes mini-map, legend, and pagination for large directories. Access from the File Explorer context menu or Command K menu.
- 🔗 **[Delegation Graph](https://docs.runmaestro.ai/agent-delegation#the-delegation-graph)** - View agent relationships on the shared Document Graph canvas. The global view defaults to Lobes; right-click a linked agent to open its connected cluster, then choose **Show all agents** to return to the fleet. Includes layout choices, a **Hide unconnected** filter, and a relationship editor. Both modes support keyboard controls for layout, fit, scroll mode, and spacing. Open from Command K or the hamburger menu; its optional hotkey is unassigned by default.

#### Keyboard Shortcuts for Analytics Features

**Usage Dashboard** (`Opt+Cmd+U` / `Alt+Ctrl+U`):

| Action                     | Key                      |
| -------------------------- | ------------------------ |
| Navigate view tabs         | Arrow Left/Right/Up/Down |
| Move between sections      | Tab / Shift+Tab          |
| Jump to first/last section | Home / End               |
| Close dashboard            | Escape                   |

On the Agents tab, Escape clears the agent filter first when it holds text, so filtering never costs you the dashboard.

**Document Graph** (Command K → "Document Graph"):

| Action                       | Key                            |
| ---------------------------- | ------------------------------ |
| Navigate to connected node   | Arrow Up/Down/Left/Right       |
| Cycle through connections    | Tab                            |
| Preview document / open link | Enter                          |
| Recenter graph on node       | Space                          |
| Cycle preview length         | P                              |
| Step back / close graph      | Escape                         |
| Search documents             | Focus search input, type query |

Escape steps back one level at a time: out of the search box first (your query stays,
so the matches are still highlighted while you arrow to one), then it clears the query,
then it closes the graph.

Additional interactions: Drag nodes to reposition, scroll to zoom, use mini-map for overview.

> **Note**: Maestro supports Claude Code, OpenAI Codex, OpenCode, Factory Droid, Copilot-CLI (beta), Qwen3 Coder (beta), and Oh My Pi (beta). Support for additional agents (Gemini CLI) may be added in future releases based on community demand.

## Quick Start

### Installation

On macOS or Linux, install from the command line with [Homebrew](https://brew.sh):

```bash
brew install --cask maestro
```

On Windows, or without Homebrew, download the latest release for your platform from the [Releases page](https://github.com/RunMaestro/Maestro/releases).

Or build from source:

```bash
git clone https://github.com/RunMaestro/Maestro.git
cd Maestro
npm install
npm run dev
```

### Development Builds

**[Download Pedram's Build](https://pedramamini.com/dropbox/maestro.zip)**, an unofficial development build for **macOS on Apple Silicon only**. It may include unfinished features.

### Requirements

- At least one supported AI coding agent installed and authenticated:
  - [Claude Code](https://docs.anthropic.com/en/docs/claude-code) - Anthropic's AI coding assistant
  - [OpenAI Codex](https://github.com/openai/codex) - OpenAI's coding agent
  - [OpenCode](https://github.com/sst/opencode) - Open-source AI coding assistant
  - [Copilot-CLI](https://docs.github.com/copilot/how-tos/copilot-cli) - GitHub's terminal coding agent (beta, multi-model via [models.dev](https://models.dev))
  - [Qwen3 Coder](https://github.com/QwenLM/qwen-code) - Alibaba's Qwen Code agent, a Gemini CLI fork (beta)
  - [Oh My Pi](https://www.npmjs.com/package/@oh-my-pi/pi-coding-agent) - Multi-model coding agent (beta, `omp` CLI)
- Git (optional, for git-aware features)

### Essential Keyboard Shortcuts

| Action              | macOS             | Windows/Linux       |
| ------------------- | ----------------- | ------------------- |
| Quick Actions       | `Cmd+K`           | `Ctrl+K`            |
| New Agent           | `Cmd+N`           | `Ctrl+N`            |
| New Terminal Tab    | `Cmd+J`           | `Ctrl+J`            |
| Previous/Next Agent | `Cmd+[` / `Cmd+]` | `Ctrl+[` / `Ctrl+]` |
| Toggle Left Panel   | `Opt+Cmd+Left`    | `Alt+Ctrl+Left`     |
| New Tab             | `Cmd+T`           | `Ctrl+T`            |
| Usage Dashboard     | `Opt+Cmd+U`       | `Alt+Ctrl+U`        |
| Concerto Stage      | `Opt+Cmd+C`       | `Alt+Ctrl+C`        |
| All Shortcuts       | `Cmd+/`           | `Ctrl+/`            |

[Full keyboard shortcut reference](https://docs.runmaestro.ai/keyboard-shortcuts)

## Screenshots

<p align="center">
  <img src="docs/screenshots/main-screen.png" alt="Maestro Main Screen" width="800">
</p>

_Main screen with multiple agents and conversation_

<p align="center">
  <img src="docs/screenshots/group-chat.png" alt="Group Chat" width="800">
</p>

_Group Chat coordinates multiple AI agents in a single conversation_

<p align="center">
  <img src="docs/screenshots/cmd-k-1.png" alt="Command Palette" width="800">
</p>

_Quick Actions palette for rapid navigation (CTRL/CMD + K)_

<p align="center">
  <img src="docs/screenshots/git-diff.png" alt="Git Diff Viewer" width="800">
</p>

_Git diff viewer with syntax highlighting_

[See more...](docs/screenshots/)

## Documentation

Full documentation and usage guide available at **[docs.runmaestro.ai](https://docs.runmaestro.ai)**

- [Installation](https://docs.runmaestro.ai/installation)
- [Getting Started](https://docs.runmaestro.ai/getting-started)
- [Features Overview](https://docs.runmaestro.ai/features)
- [Auto Run + Playbooks](https://docs.runmaestro.ai/autorun-playbooks)
- [Git Worktrees](https://docs.runmaestro.ai/git-worktrees)
- [Keyboard Shortcuts](https://docs.runmaestro.ai/keyboard-shortcuts)
- [Context Management](https://docs.runmaestro.ai/context-management)
- [MCP Server](https://docs.runmaestro.ai/mcp-server) - Connect AI apps to Maestro docs
- [Troubleshooting](https://docs.runmaestro.ai/troubleshooting)

## Community

- **Discord**: [Join Us](https://runmaestro.ai/discord)
- **GitHub Issues**: [Report bugs & request features](https://github.com/RunMaestro/Maestro/issues)
- **Swag**: [Maestro swag shop](https://runmaestro.ai/swag/) - everything is sold at cost

## Team

Meet the team behind Maestro at [runmaestro.ai/team](https://runmaestro.ai/team/).

### Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, architecture details, and contribution guidelines.

## License

[AGPL-3.0 License](LICENSE)

## Star History

<a href="https://star-history.dera.page/#runmaestro/maestro&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://star-history.dera.page/svg?repos=runmaestro/maestro&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://star-history.dera.page/svg?repos=runmaestro/maestro&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://star-history.dera.page/svg?repos=runmaestro/maestro&type=date&legend=top-left" />
 </picture>
</a>
