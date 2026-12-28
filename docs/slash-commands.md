---
title: Slash Commands
description: Create custom slash commands with template variables for your AI workflows.
icon: terminal
---

Maestro includes an extensible slash command system with autocomplete. Type `/` in the input area to open the autocomplete menu, use arrow keys to navigate, and press `Tab` or `Enter` to select.

## Built-in Maestro Commands

Maestro provides built-in slash commands that are handled internally (not sent to the AI agent):

| Command    | Description                                                                           |
| ---------- | ------------------------------------------------------------------------------------- |
| `/history` | Generate a synopsis of recent work and add to the History panel                       |
| `/wizard`  | Start the planning wizard for Auto Run documents                                      |
| `/skills`  | List available Claude Code skills for this project _(Claude Code only)_               |
| `/btw`     | Ask a side question about this conversation without adding to it _(Claude Code only)_ |

<Tip>
The `/wizard` command can take optional natural language input: `/wizard add user authentication feature` to provide initial context.
</Tip>

### Skills Enumeration

The `/skills` command displays all Claude Code skills available in your project. Skills are extensions that provide domain-specific knowledge and capabilities to Claude Code.

<Frame>
  <img src="./screenshots/skills-enumeration.png" alt="Skills enumeration showing project skills with name, token count, and description" />
</Frame>

Skills are loaded from:

- **Project skills**: `.claude/skills/<skill-name>/skill.md` in your project directory
- **User skills**: `~/.claude/skills/<skill-name>/skill.md` for personal skills

Each skill is displayed with its name, approximate token count, and description. This command is only available when using Claude Code as your AI provider.

<Note>
The `/skills` command is a Maestro feature that reads skill files directly - it doesn't invoke Claude Code's native `/skills` command (which requires an interactive terminal).
</Note>

### Side Questions

`/btw <question>` asks the tab's own model a quick question about the conversation so far, such as "which file did we rename?" or "what was the failing test called?". It is Maestro's version of Claude Code's interactive `/btw`:

- **It runs at once, even while the tab is working.** It is never queued behind the current turn.
- **It sees the whole conversation**, including tool calls and their results up to now.
- **It is not kept.** Neither the question nor the answer is added to the tab's transcript or to Claude Code's session. The answer shows on a card above the message box until you close it (the X, or <kbd>Esc</kbd> on an empty message box), or until the next `/btw` replaces it.

Maestro runs it as a throwaway fork of the tab's session (`claude --resume <id> --fork-session --no-session-persistence`) with tools off, at the tab's current model and effort. Nothing is written to disk for the fork. Side questions always run through `claude --print`, also for an agent set to the TUI token source.

From a script, `maestro-cli ask <agent> "<question>" --btw [--tab <tab-id>]` asks the same question, prints the answer, and shows it on that tab's card.

## Custom AI Commands

Create your own slash commands in **Settings → AI Commands**. Each command has a trigger (e.g., `/deploy`) and a prompt that gets sent to the AI agent.

In the conversation, a sent command shows as its `/command: description` header with only the first line of the prompt beneath it. Click the header (or that line) to expand the full prompt, and click the header again to collapse it.

Once you have more than a handful, the **Filter commands...** box at the top of the panel narrows the list. It fuzzy-matches the command name and the description, so `dpy` finds `/deploy`, and it also does a plain text search of the prompt body, which is how you find the command that mentions a file or a tool when you cannot remember what you named it. Name and description hits sort above body-only hits, the matched letters are highlighted, and the count beside the box reads `3 of 20` so you can see how much of the list you are looking at.

Commands support **template variables** that are automatically substituted at runtime. These same variables also work in [core system prompts](/prompt-customization).

### Model Tier and Effort

Each command can set the **Model tier** and the **Effort** it runs at: **Low**, **Medium**, or **High**, or **Agent** to keep the agent's own setting. A level names no model. It maps through the same tier settings Auto Run and Cue use: the agent's own tier targets first, then the provider defaults in **Settings → Models**, then Maestro's built-in table. So `/commit` at tier Low runs on Claude's small model in a Claude agent and on Codex's small model in a Codex agent. A command with a level runs at that level even when the agent is set to the Auto model. If a provider has no mapping for a level, the command runs on the agent's own setting.

Built-in commands come with a level: `/commit` and the help commands run Low, the Spec Kit, OpenSpec, and BMAD commands that write specs, designs, reviews, and research run High, and the rest of those packs run Medium. Edit `/commit` to change its level. Every command in the list shows its **Tier** and **Effort**. A set level is tinted, and **Agent** is dim.

### Conductor Variables

| Variable                | Description                                                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `{{CONDUCTOR_PROFILE}}` | Your "About Me" profile from Settings → General. Tells agents about your background, preferences, and communication style. |

### Agent Variables

| Variable               | Description                                              |
| ---------------------- | -------------------------------------------------------- |
| `{{AGENT_NAME}}`       | Agent name                                               |
| `{{AGENT_PATH}}`       | Agent home directory path (full path to project)         |
| `{{AGENT_GROUP}}`      | Agent's group name (if grouped)                          |
| `{{AGENT_SESSION_ID}}` | Agent session ID (for conversation continuity)           |
| `{{TAB_ID}}`           | The AI tab the command runs in (for `maestro-cli tab …`) |
| `{{TAB_NAME}}`         | Custom tab name (alias: `SESSION_NAME`)                  |
| `{{TOOL_TYPE}}`        | Agent type (claude-code, codex, opencode, factory-droid) |

### Path Variables

| Variable             | Description                    |
| -------------------- | ------------------------------ |
| `{{CWD}}`            | Current working directory      |
| `{{AUTORUN_FOLDER}}` | Auto Run documents folder path |

### Auto Run Variables

| Variable            | Description                                                 |
| ------------------- | ----------------------------------------------------------- |
| `{{DOCUMENT_NAME}}` | Current Auto Run document name (without .md)                |
| `{{DOCUMENT_PATH}}` | Full path to current Auto Run document                      |
| `{{LOOP_NUMBER}}`   | Current loop iteration (5-digit padded: 00001, 00002, etc.) |

### Date/Time Variables

| Variable         | Description                         |
| ---------------- | ----------------------------------- |
| `{{DATE}}`       | Current date (YYYY-MM-DD)           |
| `{{TIME}}`       | Current time (HH:MM:SS)             |
| `{{DATETIME}}`   | Full datetime (YYYY-MM-DD HH:MM:SS) |
| `{{TIMESTAMP}}`  | Unix timestamp in milliseconds      |
| `{{DATE_SHORT}}` | Short date (MM/DD/YY)               |
| `{{TIME_SHORT}}` | Short time (HH:MM)                  |
| `{{YEAR}}`       | Current year (YYYY)                 |
| `{{MONTH}}`      | Current month (01-12)               |
| `{{DAY}}`        | Current day (01-31)                 |
| `{{WEEKDAY}}`    | Day of week (Monday, Tuesday, etc.) |

### Git & Context Variables

| Variable            | Description                                 |
| ------------------- | ------------------------------------------- |
| `{{GIT_BRANCH}}`    | Current git branch name (requires git repo) |
| `{{IS_GIT_REPO}}`   | "true" or "false"                           |
| `{{CONTEXT_USAGE}}` | Current context window usage percentage     |

**Example**: A custom `/standup` command with prompt:

```
It's {{WEEKDAY}}, {{DATE}}. I'm on branch {{GIT_BRANCH}} at {{AGENT_PATH}}.
Summarize what I worked on yesterday and suggest priorities for today.
```

### Passing Arguments to Commands

Any text typed after a slash command is treated as arguments and included in the prompt sent to the agent.

**Explicit placement with `$ARGUMENTS`**: Use `$ARGUMENTS` in your prompt to control exactly where user input is inserted:

```
# Prompt for /plan command
Create a plan for: $ARGUMENTS
```

Typing `/plan user authentication flow` sends: `Create a plan for: user authentication flow`

**Automatic appending**: If your prompt doesn't contain `$ARGUMENTS`, any trailing text is automatically appended after the prompt:

```
# Prompt for /commit command
Please commit all changes with a descriptive message
```

Typing `/commit fix the login bug` sends:

```
Please commit all changes with a descriptive message

fix the login bug
```

<Tip>
Use `$ARGUMENTS` for precise control over where user input appears within your prompt. Omit it for simple commands where appending is sufficient.
</Tip>

## Spec-Kit Commands

Maestro bundles [GitHub's spec-kit](https://github.com/github/spec-kit) methodology for structured feature development:

| Command                  | Description                                                   |
| ------------------------ | ------------------------------------------------------------- |
| `/speckit.help`          | Learn how to use spec-kit with Maestro                        |
| `/speckit.constitution`  | Create or update the project constitution                     |
| `/speckit.specify`       | Create or update feature specification                        |
| `/speckit.clarify`       | Identify underspecified areas and ask clarification questions |
| `/speckit.plan`          | Execute implementation planning workflow                      |
| `/speckit.tasks`         | Generate actionable, dependency-ordered tasks                 |
| `/speckit.analyze`       | Cross-artifact consistency and quality analysis               |
| `/speckit.checklist`     | Generate custom checklist for feature                         |
| `/speckit.taskstoissues` | Convert tasks to GitHub issues                                |
| `/speckit.implement`     | Execute tasks using Maestro Auto Run with worktree support    |

See [Spec-Kit Commands](/speckit-commands) for the complete workflow guide.

## OpenSpec Commands

Maestro bundles [OpenSpec](https://github.com/Fission-AI/OpenSpec) for spec-driven change management. These commands help you propose, implement, and archive changes systematically:

| Command               | Description                                                          |
| --------------------- | -------------------------------------------------------------------- |
| `/openspec.help`      | Learn how to use OpenSpec with Maestro                               |
| `/openspec.proposal`  | Create a change proposal with specs, tasks, and optional design docs |
| `/openspec.apply`     | Implement an approved change proposal by executing tasks             |
| `/openspec.archive`   | Archive a completed change after deployment                          |
| `/openspec.implement` | Convert OpenSpec tasks to Maestro Auto Run documents                 |

See [OpenSpec Commands](/openspec-commands) for the complete workflow guide and directory structure.

## Agent Native Commands

Maestro automatically discovers the commands your provider already knows about and
shows them in the `/` autocomplete alongside Maestro's own. How they are discovered
depends on the provider:

| Provider    | Discovered from                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------- |
| Claude Code | The `system/init` event when the agent starts                                                      |
| Codex       | `<CODEX_HOME>/skills/<name>/SKILL.md`, `.codex/skills/`, and `<CODEX_HOME>/prompts/*.md`           |
| OpenCode    | `.opencode/commands/*.md`, `~/.opencode/commands/*.md`, and the `command` block in `opencode.json` |
| Copilot CLI | A built-in list                                                                                    |

For Codex and OpenCode, Maestro expands the command itself: the file's contents are
substituted into your message before it is sent, because both CLIs run headless under
Maestro and would otherwise receive a literal `/name`. A project-local command shadows
a global one with the same name, and a Codex skill marked `user-invocable: false` is
skipped, matching Codex's own picker.

<Note>
Provider **built-in** commands (`/compact`, `/model`, `/review`, ...) only work where the
CLI implements them outside its interactive TUI. For Codex and OpenCode they are not
offered at all, since there is no on-disk prompt for Maestro to expand.
</Note>

### Claude Code: Supported in Batch Mode

Claude Code runs in batch/print mode within Maestro, which means only certain native commands work. The following commands are **supported**:

| Command            | Description                                          |
| ------------------ | ---------------------------------------------------- |
| `/compact`         | Compact conversation history to reduce context usage |
| `/cost`            | Show token usage and cost for the session            |
| `/init`            | Initialize a CLAUDE.md file in the project           |
| `/pr-comments`     | Address PR review comments                           |
| `/release-notes`   | Generate release notes                               |
| `/review`          | Request a code review                                |
| `/security-review` | Perform a security review                            |

Additionally, any **custom commands from Claude Code plugins/skills** (e.g., `/commit`, `/pdf`, `/docx`) are fully supported and will appear in the autocomplete menu.

### Claude Code: Not Supported in Batch Mode

The following Claude Code commands are **interactive-only** and don't work through Maestro:

| Command              | Reason                                                     |
| -------------------- | ---------------------------------------------------------- |
| `/mcp`               | MCP server management requires interactive TUI             |
| `/help`              | Help display is interactive                                |
| `/clear`             | Conversation clearing is handled differently in batch mode |
| `/config`            | Configuration requires interactive prompts                 |
| `/model`             | Model switching mid-session requires TUI                   |
| `/permissions`       | Permission management is interactive                       |
| `/memory`            | Memory/CLAUDE.md editing requires TUI                      |
| `/rewind`            | Conversation rewind requires interactive selection         |
| `/vim`               | Vim mode is a TUI feature                                  |
| `/doctor`            | Diagnostics run as a separate CLI command                  |
| `/login` / `/logout` | Authentication is interactive                              |
| `/bug`               | Bug reporting requires interactive input                   |

<Tip>
For commands like `/mcp` or `/config`, use the Claude Code CLI directly in a terminal: `claude mcp` or `claude config`.
</Tip>
