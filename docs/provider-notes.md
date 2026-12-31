---
title: Provider Notes
description: Feature differences between Claude Code, Codex, OpenCode, Factory Droid, Copilot-CLI, Hermes, Pi, Qwen3 Coder, and Oh My Pi providers.
icon: puzzle
---

Each AI provider has unique capabilities and limitations. Maestro adapts its UI based on what each provider supports.

## Custom Configuration

All providers support custom command-line arguments and environment variables. Configure these in **Settings → Providers** for each agent type.

<Frame>
  <img src="./screenshots/provider-config.png" alt="Provider configuration showing custom arguments and environment variables" />
</Frame>

### Custom Arguments

Additional CLI arguments are appended to every call to the agent. Common use cases:

- **Claude Code**: `--model claude-sonnet-4-20250514` to specify a particular model
- **Codex**: `-m o3` to use a specific OpenAI model
- **OpenCode**: `--model anthropic/claude-sonnet-4-20250514` to configure the model

### Environment Variables

Environment variables are passed to the agent process. Use these for:

- API keys and authentication tokens
- Configuration overrides (e.g., `CLAUDE_CONFIG_DIR` or `CODEX_HOME` for [multiple accounts](/multi-provider))
- Provider-specific settings

<Note>
The `MAESTRO_SESSION_RESUMED` variable is automatically set to `1` when resuming sessions - you don't need to configure this manually.
</Note>

## Claude Code

| Feature            | Support                                                                        |
| ------------------ | ------------------------------------------------------------------------------ |
| Image attachments  | ✅ New and resumed sessions                                                    |
| Session resume     | ✅ `--resume` flag                                                             |
| Read-only mode     | ✅ `--permission-mode plan`, shell tools off                                   |
| Ask-back questions | ✅ Standard permission mode only                                               |
| Slash commands     | ⚠️ Batch-mode commands only ([details](/slash-commands#agent-native-commands)) |
| Cost tracking      | ✅ Full cost breakdown                                                         |
| Model selection    | ❌ Configured via Anthropic account                                            |
| Context operations | ✅ Merge, export, and transfer                                                 |
| Thinking display   | ✅ Streaming assistant messages                                                |
| Mid-turn input     | ❌ Batch mode only ([details](#mid-turn-input))                                |

**Notes**:

- Claude Code's TUI supports injecting user messages mid-turn (between tool calls in its agentic loop), but this is not available in batch mode (`--print`). Maestro uses batch mode, so new messages are queued and sent after the current turn completes via `--resume`. This is a limitation of the CLI's batch interface, not Maestro.
- Maestro sets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` by default for every Claude Code spawn (desktop UI, CLI batch, `--live`, SSH). This disables Claude Code's `Bash run_in_background`. The variable alone no longer covers the `Monitor` tool (current Claude Code still offers it), so while the variable is on Maestro also passes `--disallowedTools=Monitor`. Background tasks and Monitors are incompatible with Maestro for three reasons: (1) short-lived CLI batch sessions exit before background tasks finish, silently losing results; (2) the polling wrapper Claude Code generates around each background task can deadlock on a self-matching `pgrep -f` predicate when the watched command regex appears verbatim in the wrapper's own argv, leaving long-running desktop tabs stuck on a zsh `until` loop that can never satisfy its exit condition; and (3) in TUI mode Maestro quits Claude Code when the turn ends, which kills a Monitor the agent said it was watching with. Maestro's multi-tab terminals cover the same use cases (watch a dev server, tail a log) more reliably. To re-enable, export `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=0` from your shell, or set it per-agent under **Settings → Providers → Claude Code → Environment Variables**. That brings back both features.
- Ask-back questions require Standard permission mode. In Standard mode Maestro injects a permission relay into Claude Code (API mode) that surfaces tool approvals and `AskUserQuestion` ask-backs as in-app prompts you answer inline. Full Access passes `--dangerously-skip-permissions` and skips the relay, so an `AskUserQuestion` call there has nowhere to go: the question never appears and the turn stalls until you stop the agent. A follow-up message won't recover it either: it only queues behind the stalled turn, which never completes to dispatch it. Read-Only mode also runs without the relay. SSH remote agents can't use Standard mode at all: a Standard-mode Claude Code spawn over SSH fails loudly (the relay socket is local-only and can't mediate a remote spawn) rather than downgrading, so SSH agents always run in Full Access or Read-Only, which is why ask-backs never surface there. This is the expected trade-off of bypassing permissions, not a defect; switch the tab to Standard mode when you want ask-back questions to work.

### Token Source

A Claude Code agent can run each turn in one of two ways. Pick one per agent under **Settings → Providers → Claude Code** (or in the New Agent / Edit Agent dialog), and Maestro can show a matching pill on each captured turn.

| Mode        | Pill          | Behavior                                                                                                                   |
| ----------- | ------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `claude -p` | `claude -p`   | Runs every turn through `claude --print`.                                                                                  |
| TUI Wrapper | `TUI Wrapper` | Runs every turn through Claude Code's interactive TUI, driven by maestro-p.                                                |
| Dynamic     | `Dynamic ...` | Starts on the TUI Wrapper, switches to `claude -p` when a plan window is near its limit, and switches back once it resets. |

**The mode does not decide what you are billed.** The agent's credentials do:

- **Signed in with a Claude plan** (Pro, Max, Team): both modes draw from that plan's 5-hour and weekly limits. Anthropic confirms this for `claude -p` in [Monthly API credits for Max and Team plans](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-and-team-plans).
- **An API key, gateway, or cloud provider** (`ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, Bedrock, Vertex) in the agent's environment: both modes bill that credential instead. A Max or Team plan's monthly API credits are spent this way, through a key from the linked Claude Console organization.

<Note>
Dynamic's switch only buys time when the agent also has an API key. Signed in with a plan alone, `claude -p` hits the same limit the TUI just hit, and [Agent Resilience](/agent-resilience) is what carries the turn to the reset.
</Note>

<Warning>
Anthropic plans to make `--bare` the default for `claude -p` in a future Claude Code release. Bare mode never reads your plan login, so a `claude -p` agent with no API key would start failing with "Failed to authenticate". If that happens, switch the agent to TUI Wrapper.
</Warning>

The pill is off by default. Turn it on under **Settings → Display → Provider Mode Pill** to show it under chat responses and on History entries.

When a window does run dry, [Agent Resilience](/agent-resilience) takes the turn over: it reads the reset moment out of Claude's own banner (`resets 11:40am (America/Chicago)`) and resends your prompt then, instead of leaving you to notice and retype it.

The TUI Wrapper and Dynamic modes are powered by **maestro-p**, a small standalone helper that drives Claude Code's interactive TUI and hands Maestro the same output `claude -p` would. It ships bundled with the desktop app, so local agents work out of the box.

Like `claude -p`, maestro-p never stops on a permission prompt: it runs Claude with permissions bypassed, unless the agent is in read-only (plan) mode. A Task subagent's tool calls show up under the Task card as they run, and each turn reports its cost and per-model usage from Claude's own tracker.

<Note>
For [SSH remote agents](/ssh-remote-execution), maestro-p must be installed on the **remote host's** PATH, since the TUI runs there rather than on your machine. If it is missing, Maestro disables the TUI Wrapper and Dynamic options and falls back to `claude -p`. Install it from the [maestro-p install page](https://runmaestro.ai/maestro-p/), then click **Re-check** in the agent's Claude Token Source panel.
</Note>

## Codex (OpenAI)

| Feature            | Support                                               |
| ------------------ | ----------------------------------------------------- |
| Image attachments  | ⚠️ New sessions only (not on resume)                  |
| Session resume     | ✅ `exec resume <id>`                                 |
| Read-only mode     | ✅ `--sandbox read-only`                              |
| Slash commands     | ✅ Custom skills and prompts (built-ins are TUI only) |
| Cost tracking      | ❌ Token counts only (no pricing)                     |
| Model selection    | ✅ `-m, --model` flag                                 |
| Context operations | ✅ Merge, export, and transfer                        |
| Thinking display   | ✅ Reasoning tokens (o3/o4-mini)                      |

**Notes**:

- Codex's `resume` subcommand doesn't accept the `-i/--image` flag. Images can only be attached when starting a new session. Maestro hides the attach image button when resuming Codex sessions.
- Your **custom** Codex commands appear in Maestro's `/` autocomplete. Maestro reads them straight off disk from `<CODEX_HOME>/skills/<name>/SKILL.md` and `.codex/skills/` (plus `<CODEX_HOME>/prompts/*.md` on older Codex builds), so no extra setup is needed. `CODEX_HOME` is honoured, and a project-local command shadows a global one with the same name. A skill marked `user-invocable: false` is skipped, matching Codex's own picker.
- Because Maestro drives Codex through `codex exec`, the CLI never expands the slash itself. Maestro substitutes the command's file contents before sending, so the agent receives the fully expanded prompt.
- Codex's **built-in** [slash commands](https://developers.openai.com/codex/cli/slash-commands) (`/compact`, `/diff`, `/model`, etc.) are still unavailable: they are implemented inside the interactive TUI and have no on-disk prompt to expand.
- Codex commands on an SSH remote agent are not discovered yet, since the skills live on the remote host.

### Nonfatal notices

Codex can report configuration notices as item-level `error` events without
failing the turn. In standard desktop agent chats, Maestro displays these as
separate **STDERR** diagnostics even when **Thinking** is off. They are not
assistant answers and do not trigger failure or reasoning-effort retries.
Top-level errors and `turn.failed` events still use normal error handling.

These examples show a synthetic warning followed by a successful answer, with
Thinking off, in dark and light themes:

<Tabs>
  <Tab title="Dark">
    ![Codex warning separate from the successful answer in Dracula](./screenshots/codex-nonfatal-notice.dracula.png)
  </Tab>
  <Tab title="Light">
    ![Codex warning separate from the successful answer in Catppuccin Latte](./screenshots/codex-nonfatal-notice.catppuccin-latte.png)
  </Tab>
</Tabs>

## OpenCode

| Feature            | Support                        |
| ------------------ | ------------------------------ |
| Image attachments  | ✅ New and resumed sessions    |
| Session resume     | ✅ `--session` flag            |
| Read-only mode     | ✅ `--agent plan`, shell off   |
| Slash commands     | ❌ Not supported               |
| Cost tracking      | ✅ Per-step costs              |
| Model selection    | ✅ `--model provider/model`    |
| Agent selection    | ✅ `--agent <name>`            |
| Context operations | ✅ Merge, export, and transfer |
| Thinking display   | ✅ Streaming text chunks       |

**Notes**:

- OpenCode uses the `run` subcommand which auto-approves all permissions (similar to Codex's YOLO mode). Maestro enables this via the `OPENCODE_CONFIG_CONTENT` environment variable.
- **OpenCode effort** (OpenCode 1.1.1 or later) comes from the chosen model's variants. When the model lists any, the composer's effort pill and the Model & Effort modal offer them, and Maestro runs the turn with `--model provider/model#variant` on 2.x or `--variant` on 1.x. A saved effort that the chosen model does not list stays saved but is left off the turn, and applies again when you go back to a model that lists it. An agent on an SSH remote runs without an effort, because Maestro reads the version and levels on this machine only. A model with no variants shows no effort control, and neither does an agent with no model chosen.

## Factory Droid

| Feature            | Support                     |
| ------------------ | --------------------------- |
| Image attachments  | ✅ New and resumed sessions |
| Session resume     | ✅ `-s, --session-id` flag  |
| Read-only mode     | ✅ Default mode, shell off  |
| Slash commands     | ❌ Not supported            |
| Cost tracking      | ❌ Token counts only        |
| Model selection    | ✅ `-m, --model` flag       |
| Context operations | ✅ Merge and transfer       |
| Thinking display   | ✅ Emits thinking content   |

**Notes**:

- Maestro drives Factory Droid through its `droid exec` batch subcommand with `-o stream-json` output. Read-only agents run in the default mode with no auto-approval flags and with the shell tool (`Execute`) off, so they read and search but do not run commands such as `git log`.

## Copilot-CLI

| Feature            | Support                         |
| ------------------ | ------------------------------- |
| Image attachments  | ✅ `@file` / `@image` mentions  |
| Session resume     | ✅ `--continue` / `--resume`    |
| Read-only mode     | ✅ CLI tool permission rules    |
| Slash commands     | ⚠️ Interactive mode only        |
| Cost tracking      | ❌ Per-model token counts only  |
| Model selection    | ✅ `--model` flag (multi-model) |
| Context operations | ✅ Merge and transfer           |
| Thinking display   | ✅ `assistant.reasoning` events |

**Notes**:

- Copilot-CLI is multi-model via [models.dev](https://models.dev). Maestro maps image uploads to temporary-file `@image` mentions in the prompt, which also works on resumed sessions.

## Hermes

| Feature            | Support               |
| ------------------ | --------------------- |
| Image attachments  | ✅ `--image` flag     |
| Session resume     | ❌ Not supported      |
| Read-only mode     | ❌ Not supported      |
| Slash commands     | ❌ Not supported      |
| Cost tracking      | ❌ Not supported      |
| Model selection    | ✅ `-m` flag          |
| Context operations | ✅ Merge and transfer |
| Thinking display   | ❌ Not supported      |

**Notes**:

- Hermes is [Nous Research's](https://hermes-agent.nousresearch.com/) coding agent. Set a documented model override (for example `anthropic/claude-sonnet-4-20250514`) under **Settings → Providers → Hermes**, or leave it blank for the CLI default.
- On Windows, Maestro passes batch prompts through stdin with `hermes chat -Q --yolo --query-file -`. The explicit query source keeps Auto Run and tab naming out of the interactive TUI without exposing long prompts to the Windows command-line limit. Hermes must support `chat --query-file`; update Hermes if your installation does not list it in `hermes chat --help`.

## Pi

| Feature            | Support                        |
| ------------------ | ------------------------------ |
| Image attachments  | ✅ `@path` mentions            |
| Session resume     | ✅ `--session` flag            |
| Read-only mode     | ✅ `--tools read,grep,find,ls` |
| Slash commands     | ❌ Not supported               |
| Cost tracking      | ✅ Supported                   |
| Model selection    | ✅ `--model` flag              |
| Context operations | ✅ Merge and transfer          |
| Thinking display   | ✅ Streaming text chunks       |

**Notes**:

- [Pi](https://pi.dev/) is a customizable agent harness. Maestro uses its JSON output mode and enforces read-only agents by restricting the tool set to read-only tools.

## Qwen3 Coder

| Feature            | Support                   |
| ------------------ | ------------------------- |
| Image attachments  | ❌ Not wired              |
| Session resume     | ✅ `--resume` flag        |
| Read-only mode     | ✅ `--approval-mode plan` |
| Slash commands     | ❌ Not supported          |
| Cost tracking      | ❌ Not supported          |
| Model selection    | ✅ `-m` flag              |
| Context operations | ✅ Merge and transfer     |
| Thinking display   | ✅ Supported              |

**Notes**:

- [Qwen3 Coder](https://github.com/QwenLM/qwen-code) is Alibaba's Qwen Code agent, a Gemini CLI fork. It is multi-provider, so any model id works (for example `qwen3-coder-plus` or an OpenAI-compatible id); leave the model blank for the account default.

## Oh My Pi

| Feature            | Support                     |
| ------------------ | --------------------------- |
| Image attachments  | ✅ Supported                |
| Session resume     | ✅ Supported                |
| Read-only mode     | ✅ `--tools read,grep,glob` |
| Slash commands     | ❌ Not supported            |
| Cost tracking      | ✅ Supported                |
| Model selection    | ✅ Supported                |
| Context operations | ✅ Merge and transfer       |
| Thinking display   | ✅ Supported                |

**Notes**:

- [Oh My Pi](https://www.npmjs.com/package/@oh-my-pi/pi-coding-agent) is a multi-model coding agent, invoked via the `omp` CLI.
- **OpenCode Agent** (in an agent's settings) picks the primary OpenCode agent for that Maestro agent, running it as `opencode run --agent <name>`. Use it to keep an agent pinned to a specific persona, model, and instruction set: point one Maestro agent at `build`, another at a plugin-provided agent, then group chat across them. Plugin agents (for example the ones oh-my-opencode registers) work even though `opencode agent list` doesn't print them, since OpenCode resolves the name at run time. The value is stored in that agent's Custom Arguments, so it is per-agent rather than shared across every OpenCode agent. Plan mode still forces `--agent plan` and ignores the selection for that turn; the shell, file edits and subagents are off for it, while reading, searching and web fetches still work.
