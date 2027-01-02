---
title: Configuration
description: Settings overview, updates, storage locations, and cross-device sync.
icon: gear
---

## Settings Overview

Open Settings with `Cmd+,` / `Ctrl+,` or via **Quick Actions** (`Cmd+K` / `Ctrl+K`) → "Open Settings".

In the sidebar, use the chevron beside a tab such as **Models** to expand or collapse its panels without changing the current page. Your manual choice overrides automatic expansion while Settings is mounted. On narrow screens, panels appear under the selected tab in the horizontal tab strip.

Settings are organized into tabs:

| Tab                               | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **General**                       | About Me (conductor profile), [system-wide hotkey to summon Maestro](./keyboard-shortcuts#system-wide-hotkey-summon-maestro), Primary Agent, Maestro CLI, power management, quit confirmation, updates, privacy, storage location, log level, tips, **Turn on web interface at launch** (**Web Interface**, off by default; `maestro-cli settings set webInterfaceAutoStart true`, see [Remote Control](./remote-control))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Conversations**                 | Input send behavior, Forced Parallel Execution, spell checking, default thinking mode and tool calls, automatic tab naming and tab placement, the default [History](./history) toggle and synopsis timing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Automation**                    | [Cross-Agent Mentions](./cross-agent-mentions), [consultation budget](./agent-delegation#the-consultation-budget) for peer consults and delegations, [Auto Run](./autorun-playbooks) time limits and programme, auto-resume on a provider limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Display**                       | [Typography](#typography) (a font and size per surface, presets, custom fonts, zoom), log buffer, rendering options, max output lines per response, document graph settings, context window warnings, [Accessibility](#accessibility) (Color Blind Mode, Bionify reading emphasis)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Shortcuts**                     | Customize keyboard shortcuts (see [Keyboard Shortcuts](./keyboard-shortcuts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Themes**                        | Dark, light, and vibe mode themes, custom theme builder with import/export, Follow System Appearance (light/dark theme pair)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Notifications**                 | OS notifications, custom command notifications, spoken notices, toast notification duration, position, and width                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **AI Commands**                   | View and edit slash commands, [Spec-Kit](./speckit-commands), [OpenSpec](./openspec-commands), and [BMAD](./bmad-commands) prompts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Maestro Prompts**               | Browse and edit the 23 core system prompts (wizard, Auto Run, group chat, context, etc.). Changes take effect immediately; reset to bundled defaults at any time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Models**                        | [Local Models](./local-models#models). The **Models** row opens the **Overview** (what is on disk and what is in use). Its panels: **Library** (download, pause, verify, and remove models, the **Engines** they run on, and **Add from Hugging Face**), **Sources** (endpoints, the model server, VoiceStudio, [Whisper models](./local-models#whisper-models)), [**System One**](./local-models#system-one) (the **System One engine** card, the tasks that return a judgment with their **If no answer** policy, **System One for agents**, the **Decision ledger**, and the [**Semantic index**](./local-models#the-semantic-index-card) card; drive it with `maestro-cli s1`), **System Two** (the **Utility source**, the tasks that write text, [**Tier defaults**](./local-models#tier-defaults)), and [**Gateway**](./local-models#gateway) (each agent's gateway URL and [Maestro proxy](./local-models#the-maestro-proxy) mode, **Maestro proxy default**, overrides, and the **Maestro token proxy** usage card; drive it with `maestro-cli update-agent --gateway-url`, `--proxy-mode` and `maestro-cli models proxy`). Point a task at a model with `maestro-cli models assign <task> <source>`. Not an Encore Feature; opening it downloads nothing. Open a panel with `maestro-cli open settings --tab models --sub-tab <panel>`, and drive the Library with `maestro-cli models`. Where model files download from has no field: set it with `maestro-cli models config set download-base <url>` |
| **SSH Hosts**                     | Configure remote hosts for [SSH agent execution](./ssh-remote-execution)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Environment**                   | [Global environment variables](#global-environment-variables) that cascade to all agents and terminal sessions, default terminal shell, GitHub CLI path, **Use system browser for links** (**Default Browser**) and other browser settings                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Plugins**                       | Enable or disable built-in [Encore Features](./encore-features) and community plugins, with per-plugin settings and permissions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **WakaTime** _(in Plugins tab)_   | WakaTime integration toggle, API key, detailed file tracking - under the **Usage & Stats** plugin's settings                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **A Cappella** _(in Plugins tab)_ | [Voice](./voice-mode#settings-at-a-glance) settings under the **A Cappella** plugin: **Microphone**, **Voice setup**, **Voice Controls** (wake word, stop word, send phrases, hotkeys, timing), **Voice and Speed**, **Voice session**, **Idle timeout**, **Paired Devices**, and the diagnostics cards. Read or write any of them with `maestro-cli settings get` / `settings set acappella.<path>`. [Dictation](./local-models#dictation) records through the same **Microphone** and uses the same **Tap vs hold** threshold (`acappella.controls.holdThresholdMs`), as do the [document chat](./general-usage#chatting-with-a-document) and Quick Chat microphones                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **About**                         | Version and build, and link pills for the website, Discord, docs, swag shop, and privacy policy. See [About Maestro](./achievements#about-maestro)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## Typography

**Settings → Display → Fonts.** Maestro does not have one font: it has a font per surface, so the places you read and the places you work can use different faces.

![The Display tab's font controls, with a picker per surface](./screenshots/settings-fonts.png)

Two surfaces are the roots that everything else can follow:

- **Interface** - the whole app, and the proportional face other surfaces inherit.
- **Terminal** - the command terminal, and the fixed-width face other surfaces inherit. A Nerd Font here gets you shell prompt glyphs.

Four more surfaces each pick their own face, or inherit:

| Surface            | What it covers                                                     |
| ------------------ | ------------------------------------------------------------------ |
| **AI Chat**        | The AI transcript, in the main panel and in tiled panes            |
| **File Preview**   | A file being read                                                  |
| **File Editor**    | A file being edited                                                |
| **Document Graph** | Node titles and previews in the [Document Graph](./document-graph) |

Each surface has its own size, which can also inherit. Press **Up** / **Down** on any picker to step through the installed faces and preview them live.

### Presets

**Factory Reset Fonts** sets every font and size at once:

- **Default** - proportional to read, monospace to work. The interface, AI chat, and file preview are proportional; the terminal and file editor are monospace.
- **Hacker** - monospace everywhere. The original Maestro look.

Maestro tells you which preset is active, or that you have customized away from both.

### Save and restore your own setup

A preset overwrites every font and size, so **Save & Restore Customizations** keeps yours. Click **Save Customizations** once you like what you have, then try a preset or keep tinkering, and **Restore Customizations** puts your fonts back in one click.

There is one slot, and saving again replaces it (Maestro asks first). Zoom is not part of a saved setup, so restoring one never changes how big everything is.

### Custom fonts

The pickers list fonts Maestro knows about. If you have a font installed that is not in the list, add its name once under **Manage Custom Fonts** and it becomes available in every picker.

<Warning>
Type the family name exactly as the system reports it. A name that is not installed cannot be resolved, and the surface falls back to the browser default rather than telling you it failed.
</Warning>

### Zoom

**Zoom** scales every surface by the same amount, so the sizes you set relative to each other are preserved. `Cmd+=` / `Cmd+-` adjusts it and `Cmd+Shift+0` resets it.

<Tip>
You are offered the Default and Hacker presets once, on first run, so you do not have to find this screen to make Maestro readable. Nothing there is permanent - every choice is a setting you can change here later. See [First run](./getting-started#first-run).
</Tip>

## Curtains

**Settings** -> **Display** -> **Curtains** -> **Curtain up at launch** (on by default) hangs a theatre curtain while Maestro loads and opens it once the app is ready. It opens at the moment the app would have appeared anyway, so it adds no time to startup, and it never takes a click or a key. It plays in the main window on a cold start only, not when a window reloads. Turn it off here, or run `maestro-cli settings set curtainUpAtLaunch false`.

You can also close the curtains yourself: run **Curtains** from Quick Actions (`Cmd+K`), bind it a shortcut, or run `maestro-cli curtains close`. See [Keyboard Shortcuts](./keyboard-shortcuts#global-shortcuts).

The curtains close over every Maestro window at once and show "Intermission" with a count: how many agents still work, and how many need you. They never show agent names or content. Agents, Auto Run, and Cue keep running behind them. While they are closed, they take every key. To raise them, press `Enter` or `Escape`, press the Curtains shortcut again, click or tap the curtain, or run `maestro-cli curtains open`. The curtains are a screen, not a lock: anyone at the keyboard can raise them.

## Maestro Prompts

Maestro ships with 23 core system prompts that control wizard conversations, Auto Run behavior, group chat moderation, context management, and more. You can customize any of them via the **Maestro Prompts** tab in Settings.

**To edit a prompt:**

1. Open **Settings** (`Cmd+,` / `Ctrl+,`) → **Maestro Prompts** tab
2. Select a prompt from the category list on the left
3. Edit the content in the editor
4. Click **Save** - changes take effect immediately (no restart needed)

**To reset a prompt:**

Click **Reset to Default** to restore the bundled version. This also takes effect immediately.

Customizations are stored separately from bundled prompts and survive app updates. You can also access the four most common prompts directly from **Quick Actions** (`Cmd+K` / `Ctrl+K`): Maestro System Prompt, Auto Run Default, Commit Command, and Group Chat Moderator.

For template variables, the `{{INCLUDE:name}}` and `{{REF:name}}` directives, creating reusable prompt fragments, and more, see the full [Prompt Customization](/prompt-customization) guide.

## Accessibility

The **Display** tab includes an **Accessibility** section that groups visual aids for color vision deficiencies and long-form reading. Open it via **Settings** (`Cmd+,` / `Ctrl+,`) → **Display** → scroll to **Accessibility**.

### Color Blind Mode

Toggle **Color Blind Mode** to swap Maestro's default red / green / yellow semantics for [Wong's colorblind-safe palette](https://www.nature.com/articles/nmeth.1618) (_Nature Methods_, 2011). The palette uses distinct hue **and** luminance steps so the signal survives protanopia, deuteranopia, tritanopia, and grayscale displays.

The toggle applies across the desktop app:

| Surface                                     | Default                     | Color Blind Mode           |
| ------------------------------------------- | --------------------------- | -------------------------- |
| Agent status dot - Ready                    | Theme green                 | Teal (`#009988`)           |
| Agent status dot - Thinking                 | Theme yellow                | Orange (`#EE7733`)         |
| Agent status dot - Error                    | Theme red                   | Vermillion (`#CC3311`)     |
| Agent status dot - Connecting               | Orange `#ff8800`            | Strong Blue (`#0077BB`)    |
| Diff viewer add / remove rows               | Green / red tints           | Teal / vermillion tints    |
| Diff viewer add / remove counts             | `text-green-500/-red-500`   | Teal / vermillion          |
| File explorer git status icons              | Theme success/error/warning | Teal / vermillion / orange |
| History activity graph (Auto bar)           | Theme yellow                | Orange                     |
| [Usage Dashboard](./usage-dashboard) charts | Theme accents               | Wong agent / line palette  |
| File extension badges                       | Theme accent                | Per-language Wong colors   |

Surfaces that aren't recolored: theme accent itself, file extension labels in plain text, terminal ANSI output (controlled by your terminal theme), the "Waiting for input" pulsing dot (uses theme accent), and the Cue activity bar (already uses a colorblind-safe cyan).

### Bionify Emphasis (Reading Mode)

Bionify-style emphasis bolds the leading fixation portion of each word to make long-form reading easier. It is opt-in and applies **only** to dedicated readers - File Preview and Auto Run document panes. Terminals, logs, chat input, and AI output stay unchanged so they remain easy to copy/paste.

Off, and on, on the same document:

![File preview without Bionify emphasis](./screenshots/bionify-file-preview-before.png)

![The same file preview with Bionify emphasis on](./screenshots/bionify-file-preview-after.png)

The toggle sits in the reader's own toolbar, so you can turn it on for the document in front of you without opening Settings:

![The Bionify toggle in the file preview toolbar](./screenshots/bionify-file-preview-highlighted.png)

- **Intensity** - Soft / Default / Strong. Controls how aggressive the fixation emphasis is.
- **Algorithm** - Advanced override of the fixation formula. Format: `[+|-] N1 N2 N3 N4 frac` where `-` skips common English words (`a`, `and`, `the`) and `+` highlights every word. The four integers set how many characters are emphasized for words of length 1-4, and `frac` is the fraction of characters emphasized for longer words (e.g. `0.4` = first 40%). Default: `- 0 1 1 2 0.4`. Click the **info** icon next to the toggle for the in-app reference.

## Conductor Profile

The **Conductor Profile** (Settings → General → **About Me**) is a short description of yourself that gets injected into every AI agent's system prompt. This helps agents understand your background, preferences, and communication style so they can tailor responses accordingly.

**To configure:**

1. Open **Settings** (`Cmd+,` / `Ctrl+,`) → **General** tab
2. Find the **About Me** text area at the top
3. Write a brief profile describing yourself

### What to Include

A good conductor profile is concise (a few sentences to a short paragraph) and covers:

- **Your role/background**: Developer, researcher, team lead, etc.
- **Technical context**: Languages you work with, tools you prefer, platforms you use
- **Communication preferences**: Direct vs. detailed, level of explanation needed
- **Work style**: Preferences for how agents should approach tasks

### Example Profile

```
Security researcher. macOS desktop. TypeScript and Python for tools.
Direct communication, no fluff. Action over process. Push back on bad ideas.
Generate markdown for Obsidian. CST timezone.
```

### How Agents Use It

When you start a session, Maestro includes your conductor profile in the system prompt sent to the AI agent. This means:

- Agents adapt their response style to match your preferences
- Technical context helps agents make appropriate assumptions
- Communication preferences reduce back-and-forth clarification

### Using in Custom Commands

You can reference your conductor profile in [slash commands](./slash-commands) using the `{{CONDUCTOR_PROFILE}}` template variable. This is useful for commands that need to remind agents of your preferences mid-conversation.

## Global Environment Variables

Configure environment variables once in Settings and they automatically apply to all AI agent processes and terminal sessions. This is perfect for managing API keys, proxy settings, custom tool paths, and other shared configuration.

### How to Configure

1. Open **Settings** (`Cmd+,` / `Ctrl+,`) → **Environment** tab
2. Add your variables in `KEY=VALUE` format using the **Add Variable** button
3. Variables apply immediately to new agent sessions and terminals
4. Click the eye button on a row to switch that variable off without deleting it

A new row starts with no name, and the name field opens straight onto the suggestions. It offers each provider's own variables (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME`, and so on) plus every name you have already set elsewhere in Maestro, so a variable you configured once on one agent is one keystroke away on the next. Type to narrow the list, pick with the arrow keys and `Enter`, or ignore it and type any name you like.

![Environment Variables](./screenshots/env-vars.png)

### Example Configuration

```env
ANTHROPIC_API_KEY=sk-proj-xxxxx
HTTP_PROXY=http://proxy.company.com:8080
HTTPS_PROXY=http://proxy.company.com:8080
DEBUG=maestro:*
MY_TOOL_PATH=~/tools/custom
```

### Important Features

- **Switch a variable off**: The eye button parks a variable - the row stays in the list with its key and value intact and still editable, but the variable is no longer passed to anything Maestro runs. Use it to test without a proxy or an API key instead of deleting the value and retyping it later. Parked variables are stored separately and are never merged into an agent or terminal environment.
- **Path expansion**: Use `~/` for home directory (e.g., `~/workspace` expands to `/Users/username/workspace`)
- **Quotes for special characters**: Variables with spaces or special characters should be quoted
- **Applied to both agents and terminals**: Global vars are available to all agent processes (Claude, OpenCode, etc.) and all terminal sessions
- **Agent-specific overrides**: You can override global variables with agent-specific settings (in agent configuration)
- **Persist across sync**: Global environment variables are included when you export or sync settings to another device

### Environment Variable Precedence

When an agent or terminal is spawned, its environment is built in this order (lowest to highest priority). Each layer overrides the one before it:

1. **System environment** - System and parent process variables Maestro inherits
2. **Global environment variables** (Settings → Environment) - Applied to all agents and terminals
3. **The agent's own variables, or else the provider-level variables** - One set, never both

Layer 3 replaces; it does not merge. Provider-level variables are defaults stored for a particular provider (Claude Code, Codex, and so on), and they reach an agent only when that agent has no variables of its own. Once an agent carries any variable in its **Environment Variables (optional)** panel, the provider-level set is dropped for that agent entirely, including keys the agent never set.

So an agent that sets only `ANTHROPIC_API_KEY` does not receive a provider-level `CLAUDE_CONFIG_DIR`. If it needs both, set both on the agent.

Provider-level variables have no editor in the current UI, so unless you have older settings carrying them, the effective order is simply: per-agent beats global beats system.

### Use Cases

- **API keys**: Set `ANTHROPIC_API_KEY` once → all Claude sessions can access it
- **Proxy settings**: Set `HTTP_PROXY` and `HTTPS_PROXY` → all network requests respect the proxy
- **Custom tool paths**: Set `MY_TOOLS=/opt/mytools` → agents can find custom utilities
- **Debugging**: Set `DEBUG=maestro:*` → enable consistent logging across all sessions
- **Language settings**: Set `LANG=en_US.UTF-8` → consistent text encoding

### Per-Agent Environment Variables

Any one agent can carry its own variables, which override the global ones for that agent only. Use this when a single agent needs a different API key, a different base URL, or a tool path the rest of your agents should not see.

The panel is labeled **Environment Variables (optional)** and it appears in two places:

- **When creating the agent** - in the **Create New Agent** dialog, below Working Directory.
- **At any time afterwards** - open **Edit Agent** and scroll to the same panel. You do not have to recreate an agent to change its variables.

Three ways to reach Edit Agent:

| Route         | How                                                |
| ------------- | -------------------------------------------------- |
| Keyboard      | `Alt+Cmd+,` / `Alt+Ctrl+,` with the agent selected |
| Left Bar      | Right-click the agent → **Edit Agent**             |
| Quick Actions | `Cmd+K` / `Ctrl+K` → "Edit Agent"                  |

You can also set them from the CLI without opening the app:

```bash
maestro-cli update-agent <agent-id> --env MY_KEY=value
maestro-cli create-agent "Reviewer" --env ANTHROPIC_BASE_URL=https://proxy.internal
maestro-cli update-agent <agent-id> --clear-env   # remove all per-agent variables
```

To send an agent's provider traffic through a proxy, prefer the agent's [Local Models gateway](/local-models#gateway) over setting a base-URL variable by hand: it picks the right variable for the provider and refuses a URL the agent could not reach. A base-URL variable you set here still wins over the gateway.

To run an agent's model on a Local Models source (the Maestro model server, or a server such as Ollama or LM Studio), set its [model source](/local-models#model-source) on the **Models** tab instead (`maestro-cli update-agent <agent-id> --model-source <source id>:<model>`). It sets the variables for Claude Code, Codex, Copilot CLI, and OpenCode. A variable you set here wins over the model source as well, and the field names it: **Not applied in full**.

The eye button parks a variable here too: the row keeps its key and value and stays editable, but the variable is not passed to the agent. Parked variables are stored separately and are never merged into a spawned process.

Here the name suggestions are narrowed to the agent's provider: a Claude agent leads with `CLAUDE_CONFIG_DIR` and the `ANTHROPIC_*` variables, a Codex agent with `CODEX_HOME`. Names you have set before are offered too, which matters most for the ones no catalog can know about, like a company proxy or an internal token.

### Seeing What an Agent Actually Runs With

Because the layers are edited in different places, no single screen shows the result. To see the merged environment for one agent, open **Quick Actions** (`Cmd+K` / `Ctrl+K`) and run **Re-authenticate Provider** on that agent (it shows the provider the active tab runs on), then expand the **Environment for &lt;agent&gt;** section. It lists one row per variable, badged with the layer whose value won.

This is the quickest way to catch the case where an agent behaves oddly because an `ANTHROPIC_BASE_URL` or API key from a layer you forgot about is overriding the one you just set. Values that look like credentials are masked until you click the eye on that row.

### Using a Different Token Backend

Maestro spawns each provider's own CLI, so it does not have a "model gateway" setting of its own. What an agent bills to, and which endpoint it talks to, is whatever its CLI reads from the environment. That makes per-agent variables the way to point one agent at a proxy, a gateway, or a company account while every other agent keeps its normal login.

Set these in **Edit Agent → Provider → Environment variables** (`Alt+Cmd+,` / `Alt+Ctrl+,`) so they apply to that agent alone, or in **Settings → Environment** to apply them everywhere.

| Provider          | Variables that redirect it                                                                                                              | Notes                                                                            |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| **Claude Code**   | `ANTHROPIC_BASE_URL` plus `ANTHROPIC_AUTH_TOKEN` (gateway token) or `ANTHROPIC_API_KEY`. `CLAUDE_CONFIG_DIR` picks a different login.   | The endpoint must speak the Anthropic Messages API. See the warning below.       |
| **Codex**         | `OPENAI_API_KEY`, and `CODEX_HOME` to point at a config directory with its own `base_url`                                               | Codex reads a custom model provider from its own config file.                    |
| **OpenCode**      | `OPENCODE_CONFIG_DIR`, plus the provider key var for whichever backend you configure (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and so on) | OpenCode recognizes roughly a hundred `*_API_KEY` vars and stores them together. |
| **Copilot CLI**   | `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` (the CLI's own precedence order)                                                     | Consulted only when there is no stored login. The backend is not redirectable.   |
| **Factory Droid** | Configured in Droid's own settings                                                                                                      | Maestro passes the environment through but does not define the vars.             |

Claude Code also honors `CLAUDE_CODE_USE_BEDROCK=1` and `CLAUDE_CODE_USE_VERTEX=1`, which route it to AWS Bedrock or Google Vertex AI. Those take credentials from the cloud SDK chain rather than from an Anthropic key, and they override the variables above.

To set one from the CLI instead:

```bash
maestro-cli update-agent <agent-id> --env ANTHROPIC_BASE_URL=https://gateway.internal/v1
maestro-cli update-agent <agent-id> --env ANTHROPIC_AUTH_TOKEN=sk-gateway-...
```

#### What Will Not Work

<Warning>
An OpenAI-compatible gateway cannot back Claude Code directly. Many routers expose only an OpenAI-shaped `/chat/completions` endpoint, while Claude Code speaks the Anthropic Messages API. Pointing `ANTHROPIC_BASE_URL` straight at one of them produces request failures, not a working agent. Put a translating proxy in between, and point `ANTHROPIC_BASE_URL` at that. Codex and OpenCode have no such problem, because they are OpenAI-shaped already.
</Warning>

A gateway that serves the Anthropic Messages API itself needs no proxy. For a Claude Code agent, set `ANTHROPIC_BASE_URL` to the gateway's base URL without a `/v1` suffix (the CLI appends `/v1/messages`), and `ANTHROPIC_AUTH_TOKEN` to your gateway key. If the gateway uses its own model IDs, set `ANTHROPIC_MODEL` to one of them; the gateway's documentation lists them. Codex and OpenCode take the gateway's OpenAI-compatible URL, which usually ends in `/v1`. Maestro does not vet third-party gateways: every prompt, file, and key the agent sends goes to that operator, and a gateway may serve a different model from the one you named. Check who runs it before you point an agent at it.

Two more things that surprise people:

- **A per-agent variable replaces the provider-level set, it does not merge with it.** An agent that sets only `ANTHROPIC_BASE_URL` stops receiving a provider-level `CLAUDE_CONFIG_DIR`. Set both on the agent if it needs both.
- **Re-authenticating cannot fix a gateway.** When an agent runs against a base URL or an API key, a failure belongs to that operator or that key, so running the provider's login command produces a successful-looking flow that changes nothing. Maestro detects this and tells you which credential is actually in play instead of offering a login that would not help.

## Checking for Updates

Maestro checks for updates on startup and once a day while it runs. Turn this off in Settings → General → **Check for updates automatically**.

**To manually check for updates:**

- **Quick Actions:** `Cmd+K` / `Ctrl+K` → "Check for Updates or Rollback"
- **Menu:** Click the hamburger menu (☰) → **Check for Updates** at the foot of the menu (the same window offers rollback)

When an update is available, you'll see:

- Current version and new version number
- Release notes summary
- **Download and Install Update** button, then **Restart to Update** when the download is done
- **Include pre-release updates** checkbox, to also offer beta and release candidate versions

### Updating During an Auto Run

You do not have to wait for an Auto Run to finish before you update. When you click **Restart to Update** while an Auto Run is going, choose **Restart and Resume Auto Run**. Maestro saves the place of each run, restarts into the new version, and continues each run at the document and loop pass it was on. The task in progress when the app quit starts over from the top, because its checkbox was not ticked yet.

- The run's clock continues from where it stopped. The time Maestro was closed is not counted, so a resumed run still counts as one run for your longest-run record and in the Usage Dashboard.
- A goal-driven run continues with the iterations it already used taken off its limit.
- A reset-on-completion document continues in the working copy it was using, so the tasks it already checked off in that pass stay done.
- A run you already asked to stop does not resume.
- Other agents that are mid-reply when you restart are still interrupted. Only Auto Runs resume.
- If Restart and Resume finds other work running that cannot resume, such as a terminal command, a Cue run, a queued message or a group chat, the dialog offers **Restart Now Anyway** instead. That restart interrupts the other work and still resumes your Auto Runs.
- If you would rather wait, choose **Restart When Idle** and Maestro restarts once interactive work ends and any short Auto Runs finish (longer ones are saved and resumed).

The same applies when you quit Maestro with an Auto Run going. Confirm the quit, and the next time you open Maestro each run continues where it stopped. A run saved by a quit stays resumable for 7 days; one saved by an update restart, for 1 hour.

While an Auto Run is working, the quit dialog has a **Resume Auto Runs on next launch** checkbox, on by default. (When every Auto Run is paused on an error, the checkbox is hidden and the runs are saved.) Clear it to use the quit as an emergency stop: every Auto Run stops and none of them comes back. This is the fastest way to stop a batch of runs you started by mistake. Press `Cmd+Q` / `Ctrl+Q`, clear the box, and choose **Quit Anyway**.

The same checkbox works with **Quit when idle** and with **Quit after active agents finish** (see [Quit Confirmation](#quit-confirmation)):

| Deferred quit | Resume Auto Runs | What happens                                                                                                                                               |
| ------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| On            | On               | Maestro waits for the other work (agent replies, terminal tasks, Cue runs, group chats), saves the Auto Runs, and quits. They continue on the next launch. |
| On            | Off              | Maestro waits for every Auto Run to finish too, then quits.                                                                                                |

### Installing Updates Automatically

Turn on Settings → General → **Install updates automatically** (shown while update checks are on) and Maestro downloads a new version and restarts into it on its own, at a moment when no work is lost. It is off by default. With it on, the update window does not open for a new version. Maestro downloads the update and shows a **Maestro (version) Ready** notice. Then it checks again each time an agent or Auto Run finishes, and once a minute.

- Nothing running: Maestro restarts into the update once it has downloaded.
- An agent mid-reply, queued messages, a running terminal or `!` shell command, a busy group chat, or a Cue run in flight: Maestro waits until they finish. A reply or command cut off mid-flight could not be continued safely.
- A terminal tab connected to an SSH remote: Maestro asks the remote what the tab's shell is running. If the remote does not answer, or has no `pgrep`, Maestro counts the tab as busy and waits.
- An Auto Run projected to finish within **Wait for Auto Runs that finish within (hours)** (default 6): Maestro waits for it to finish. The projection is the run's remaining tasks times its own average time per task so far, with each remaining loop pass added.
- An Auto Run that has not yet finished 3 tasks in this run has no projection yet. Maestro waits until it has one, unless the wait is `0`.
- An Auto Run projected to take longer, or one with no projected finish (a goal-driven run, an endless loop, a run paused on an error): Maestro saves it, restarts, and continues it as described in [Updating During an Auto Run](#updating-during-an-auto-run), with its clock and Usage Dashboard row intact.
- An Auto Run this window cannot save (one started from another Maestro window or a browser) holds the update until it finishes.

Set the wait to `0` to never wait for an Auto Run that can resume. Automatic updates never install a rollback you downloaded, but they do bring you forward again from an earlier release, so turn them off to stay on one. From the CLI: `maestro-cli settings set autoInstallUpdates true` and `maestro-cli settings set autoInstallUpdatesMaxWaitHours 6`.

### Restarting Into a Local Build When Idle

If you build and package Maestro yourself and install the new build over the running one, open the Command Palette and choose **Restart Maestro When Idle**. Maestro waits using the same rules as [Installing Updates Automatically](#installing-updates-automatically): interactive turns, queued messages, running terminal or `!` shell commands, busy group chats, and active Cue runs hold the restart; Auto Runs projected to finish within your wait limit finish first; longer or unbounded resumable Auto Runs are saved and resumed after the relaunch.

While armed, a pill above the composer shows **Restarting Maestro When Idle** with a **Cancel** button, and the Command Palette switches to **Cancel Pending Restart**; Cancel stops the restart until the last moment before it relaunches. An open Feedback draft in any window is saved before the restart commits, and a draft that cannot be saved holds the restart. If two windows hold the same draft with different changes, the second is saved as a separate draft rather than over the first. Feedback in the other windows pauses for a moment right before the restart, and resumes if Maestro stays open. The restart also waits while a Feedback reply or image is still arriving in any window. Arming **Restart Maestro When Idle** or **Quit When Idle** replaces the other while neither has committed. This action is available only in the main desktop window (not secondary windows or the browser) and refuses in unpackaged dev builds or if the launch target is missing. On Linux AppImages, Maestro relaunches the AppImage file itself.

### Quit Confirmation

Maestro asks before it quits, or before you close its main window, while work is running: an agent that is thinking, an Auto Run, a terminal task, a Cue run, or a group chat. The dialog lists the busy agents. Choose **Cancel** to keep everything running. Two options quit later instead of now:

- **Quit after active agents finish** holds the execution queues. The turns, terminal tasks, Cue runs, and group chats already running finish, then Maestro quits. Queued messages and automatic retries do not start, and a message you send meanwhile joins the queue. On the next launch the queues run in the same order. Messages to an agent hosted on another computer still go to that host and run there, and they do not delay the quit. Work that starts by itself in the meantime, such as a Cue run, is also allowed to finish.
- **Quit when idle** lets the queues run first, and quits when they are empty and nothing else is running.

A pill above the composer shows the pending quit in the meantime. Its **Cancel** button keeps Maestro open and releases the queues.

Closing the main window asks too, because it stops every running agent (on macOS the app stays in the dock, but its agents stop). If a secondary window is open, closing the main window quits the app instead.

To turn the dialog off, clear **Settings > General > Quit Confirmation > Confirm before quitting while agents are working**. It is on by default. With it off, Maestro quits and the window closes at once.

### Rolling Back to an Earlier Version

If an update causes a problem, you can go back to an earlier release from the same window. Open **Check for Updates or Rollback** and expand **Roll back to an earlier version** below the update status. From the CLI, `maestro-cli rollback` lists the earlier releases, and `maestro-cli rollback 1.0.3` downloads one.

The list shows up to 15 earlier releases that can be installed on your platform, newest first, each with its release notes. Pre-release builds appear only when **Include pre-release updates** is on. Click **Roll Back** beside a release to download it, then **Restart to Roll Back** to install it. A downloaded rollback also installs the next time Maestro quits, the same as a downloaded update.

Keep these points in mind:

- Your agents, settings, and history stay in place. An older version may not read data that a newer version wrote, so roll back only as far as you need to.
- Auto Runs in progress do not resume after a rollback, because an older version may not have that feature. Let them finish first, or use **Restart App When Idle**.
- Check for Updates offers the newest version again, so you can move forward when the fix ships.
- Maestro installs only builds signed by the same publisher as the one you run, so releases from before code signing are not offered. On macOS that is any release before v0.8.1. On Windows, only releases built after Windows code signing began are offered.
- A rollback can be started only from the desktop app or `maestro-cli`, never from the web interface, because an older version can bring back problems that a newer release fixed.

### Claude Dialog Fixes

Claude Code sometimes adds or rewords a startup dialog. A Claude Code agent in TUI (maestro-p) mode then stops on that dialog. Maestro has built-in answers for the dialogs it knows. **Claude dialog fixes** (Settings → General, under the update settings, on by default) also downloads signed answers for new dialogs from runmaestro.ai, so a Claude Code update does not break those agents until the next Maestro release. Nothing about you is sent.

- Maestro checks shortly after launch, then about every 4 hours, and again when a TUI turn fails.
- Checks run only while at least one Claude Code agent can run in TUI mode. The line under the setting tells you what is in force now, or why checks are off.
- Maestro uses a downloaded pack only when its signature is valid and it has not expired.

From the CLI: `maestro-cli harness-rules` shows the status, `harness-rules check` checks now, and `harness-rules disable` / `enable` turns the setting off or on. See [Claude Dialog Fixes](./cli#claude-dialog-fixes-harness-rules).

### Anonymous Check-in

Alongside each update check, Maestro sends a small anonymous ping so we can count how many installs are active and which platforms and themes people actually use. It is the only usage data the app reports about itself.

**What it sends:**

| Field      | Example           | Notes                                                        |
| ---------- | ----------------- | ------------------------------------------------------------ |
| Install ID | `9f3a...` (UUID)  | Randomly generated once, stored locally. Not your machine ID |
| Version    | `0.17.3`          | The Maestro version you're running                           |
| Platform   | `darwin`, `win32` | Operating system                                             |
| Arch       | `arm64`, `x64`    | CPU architecture                                             |
| Theme      | `dracula`         | Active theme ID                                              |

**What it does not send:** your name, email, IP-derived location, file paths, project names, prompts, agent output, or anything you type. The install ID is a random UUID generated on first run and kept in your local app data - it is not derived from your hardware, and it cannot be traced back to you.

**Frequency:** once when Maestro launches, then once per day if you leave it running.

**To turn it off:** Settings → General → **Check for updates automatically**. The check-in rides along with the update check, so disabling that disables both. Development and test builds never check in.

### Pre-release Channel (Beta Opt-in)

By default, Maestro only notifies you about stable releases. If you want to try new features before they're officially released, you can opt into the pre-release channel.

**To enable beta updates:**

1. Open **Settings** (`Cmd+,` / `Ctrl+,`) → **General** tab
2. Toggle **Include beta and release candidate updates** on

**What changes:**

- Update checks will include pre-release versions (e.g., `v0.11.1-rc`, `v0.12.0-beta`)
- You'll receive notifications for beta, release candidate (rc), and alpha releases
- The Update dialog will show all available pre-release versions

**Pre-release version types:**

| Suffix    | Description                                |
| --------- | ------------------------------------------ |
| `-alpha`  | Early development, may be unstable         |
| `-beta`   | Feature-complete but still testing         |
| `-rc`     | Release candidate, nearly ready for stable |
| `-dev`    | Development builds                         |
| `-canary` | Cutting-edge nightly builds                |

**Reverting to stable:** Toggle the setting off and download the latest stable release from GitHub. Pre-releases won't auto-downgrade to stable versions.

<Warning>
Pre-release versions may contain experimental features and bugs. Use at your own risk. If you encounter issues, you can always download the latest stable release from [GitHub Releases](https://github.com/RunMaestro/Maestro/releases).
</Warning>

## Notifications & Sound

Configure audio and visual notifications in **Settings** (`Cmd+,` / `Ctrl+,`) → **Notifications** tab.

### OS Notifications

Enable desktop notifications to be alerted when:

- An AI task completes
- A long-running command finishes
- The agent requires attention

**To enable:**

1. Toggle **Enable OS Notifications** on
2. Click **Test Notification** to verify it works

### Custom Notification

Execute a custom command when AI tasks complete. Use any notification method that fits your workflow.

**To configure:**

1. Toggle **Enable Custom Notification** on
2. Set the **Command Chain** - the command(s) that accept text via stdin:
   - **macOS:** `say` (text-to-speech), `afplay /path/to/sound.wav` (audio file)
   - **Linux:** `notify-send "Maestro"`, `espeak`, `paplay /path/to/sound.wav`
   - **Windows:** PowerShell scripts or third-party tools
   - **Custom:** Any command or script that accepts stdin
3. Click **Test** to verify your command works
4. Click **Stop** to interrupt a running test

**Command chaining:** Chain multiple commands together using pipes to mix and match tools. Examples:

- `say` - speak aloud using macOS text-to-speech
- `tee ~/log.txt | say` - log to a file AND speak aloud
- `notify-send "Maestro" && espeak` - show desktop notification and speak (Linux)
- `afplay ~/sounds/done.wav` - play a sound file (macOS)

### Speak When an Agent Finishes

Maestro can say one line aloud when an agent finishes a turn, for example "Backend finished". It is off until you turn it on.

**To configure:**

1. Under **Speak When an Agent Finishes**, choose **When Maestro is not focused** or **Always**
2. Click **Test** to hear a sample line

- **When Maestro is not focused** speaks only while no Maestro window is in front, which is when a toast cannot reach you.
- **Always** speaks about every finished turn.

From the command line, `maestro-cli settings set spokenNotices <off|unfocused|always>` sets the mode, and `maestro-cli notify speak "<text>"` speaks a line the way **Test** does.

The line is spoken on the computer that runs Maestro, with a local voice. This works with A Cappella switched off. Notices never overlap: when several agents finish together, each line waits its turn. Nothing is spoken while an A Cappella voice session is live.

By default the line is the agent's name and "finished", and nothing is sent anywhere. To add a short summary of what the agent did ("Backend finished: tests pass, two files changed"), assign a model to the **Spoken notices** task in **Settings -> Models -> System Two** (`maestro-cli models assign spoken-notices local:<model-id>`). An endpoint you assign receives the end of the agent's reply. See [Spoken notices](./local-models#spoken-notices).

### Toast Notifications

In-app toast notifications appear in the corner when events occur. Configure how long they stay visible:

| Duration                 | Behavior                                      |
| ------------------------ | --------------------------------------------- |
| **Off**                  | No floating toasts; history is still recorded |
| **5s / 10s / 20s / 30s** | Toast disappears after the specified time     |
| **Never**                | Toast stays until manually dismissed          |

Choose which corner toasts appear in: **Top Left**, **Top Right**, **Bottom Left**, or **Bottom Right** (the default). Toasts in a bottom corner stack upward. Toasts in a top corner stack downward, below the title bar. In both cases the newest toast is nearest the corner. In a bottom corner, the stack rises above the message input when it would otherwise cover it. To switch corners without opening Settings, search **Move Toast Notifications** in Quick Actions (<kbd>Cmd</kbd>+<kbd>K</kbd>), or run `maestro-cli settings set toastPosition top-left` (also `top-right`, `bottom-left`, `bottom-right`).

You can also set how wide toasts render:

| Width       | Behavior                                                                                        |
| ----------- | ----------------------------------------------------------------------------------------------- |
| **Small**   | Default compact size                                                                            |
| **Medium**  | Roughly 1.4x wider than Small                                                                   |
| **Large**   | Roughly 1.8x wider than Small, for longer content                                               |
| **Dynamic** | Matches the side bar on the toast's side (Right Bar or Left Bar), re-sizing live as you drag it |

#### Clicking a Toast

Most toasts are clickable, and where the click takes you depends on what the toast is about:

| The toast points at             | Clicking it                                      |
| ------------------------------- | ------------------------------------------------ |
| An agent, or one of its AI tabs | Switches to that agent and tab                   |
| A file                          | Opens the file in that agent's File Preview pane |
| A terminal tab                  | Switches to that agent and focuses the terminal  |
| An in-app browser tab           | Focuses that tab, or opens the URL in a new one  |
| An external link                | Opens it in your system browser                  |

If the target tab was closed since the toast appeared, the click still switches to the agent and tells you what was missing, so a click never silently does nothing. Scripts and agents choose the target with the `--open-*` flags on [`maestro-cli notify toast`](/cli#notifications). A toast can also carry a separate inline link button beneath its message (`--action-url`); that link is independent of the body click.

#### Notification Center

The notification center is off by default. Turn it on with **Enable notification center** in **Settings → Notifications → Notification center**, or run `maestro-cli settings set notificationCenterEnabled true`. While it is off, nothing is recorded, the bell, its menu item, and its command palette entry are hidden, its shortcut does nothing, and the inbox options below are greyed out. History recorded earlier is kept for when you turn it back on.

A toast is only on screen for a moment, so while the feature is on every one is also kept in the notification center: the bell icon in the Left Bar header, which shows a badge with the number of unread notifications. Click the bell, choose **Notification Center** from the hamburger menu, or run **Open Notification Center** from the command palette to see them newest first.

- **Unread / All** switches between what still needs attention and the full history.
- Clicking an entry marks it read and does what clicking the toast would have done, such as jumping to the agent and tab it came from.
- **Mark all as read** clears the badge. **Clear all** empties the history.
- Closing or clicking a toast marks it read. One that times out on its own stays unread.

The history keeps the most recent 200 notifications and survives a restart. Desktop windows share the same history and read state, saved in `maestro-notification-history.json` in the app data directory. Changes are committed by the main process, so independent windows cannot overwrite each other. Existing localStorage history is imported once. If you find the popups intrusive, switch off **In-App Toasts** in the bell popover beside the composer, run **Turn Off In-App Toasts** from the command palette, or set the toast duration to **Off** in Settings: in-app floating toasts are suppressed and history is still recorded. Switching them back on restores the duration you had before. **Toggle In-App Toasts** ships with no shortcut; bind one in **Settings** -> **Shortcuts**. OS notifications and custom notification commands remain enabled independently; disable both separately for inbox-only delivery.

The compact inbox, three-line message previews, and initially unbound **Open Notification Center** shortcut remain the defaults. In **Settings → Notifications → Notification center**, these enhancements are opt-in and only take effect while the notification center is enabled:

| Setting                                                       | Default | Behavior when enabled                                                                                                                                                                                                                              |
| ------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Use a larger notification center (`notificationCenterLarge`)  | Off     | Opens a wider, taller panel, bounded by the window.                                                                                                                                                                                                |
| Expand notification details (`notificationCenterDetails`)     | Off     | Adds Show details / Hide details to read the full source, title, and message without leaving the inbox.                                                                                                                                            |
| Keyboard navigation (`notificationCenterKeyboardNavigation`)  | Off     | Focuses the inbox on opening. Arrows and Home/End/PageUp/PageDown navigate, Enter activates, R marks read, Delete/Backspace dismisses, and D toggles details when enabled. Escape closes; focus returns to the caller when no navigation occurred. |
| Record each queued reply (`notificationHistoryQueuedReplies`) | Off     | Records intermediate queued replies in the inbox. By default, only the final completion is recorded.                                                                                                                                               |
| Record each Auto Run task (`notificationHistoryAutoRunTasks`) | Off     | Records each completed task in the inbox. By default, existing run outcomes, warnings, and errors are recorded.                                                                                                                                    |

**Configure notification shortcut** opens the Shortcuts tab, where **Open Notification Center** can be bound. Existing bindings are preserved.

A final completion is recorded even when you are viewing its tab. Its popup remains suppressed and the existing custom audio cue still runs. Intermediate queued and Auto Run task entries are history-only; enabling them does not add popups, OS notifications, or audio commands. Synopsis notifications remain separate from completion notifications. Dismissing an inbox entry marks it read and removes its floating toast, while retaining the history entry.

### When Notifications Trigger

Notifications are sent when:

- An AI task completes (OS notification + optional custom notification)
- An agent finishes a turn (the spoken notice, when **Speak When an Agent Finishes** is on)
- A long-running command finishes (OS notification)

## Sleep Prevention

Maestro can prevent your computer from sleeping while AI agents are actively working, ensuring long-running tasks complete without interruption.

**To enable:**

1. Open **Settings** (`Cmd+,` / `Ctrl+,`) → **General** tab
2. Scroll to the **Power** section
3. Toggle **Prevent sleep while working** on

### When Sleep Prevention Activates

Sleep prevention automatically activates when:

- Any session is **busy** (agent processing a request)
- **Auto Run** is active (processing tasks)
- **Group Chat** is in progress (moderator or agents responding)

When all activity stops, sleep prevention deactivates automatically.

### Keep the Display Awake

By default Maestro keeps the machine running but lets the screen go dark, so the screen saver, the screen lock, and your normal power settings all behave as usual.

Turn on **Keep the display awake** (in the same **Power** section, off by default) when you want to watch a long run instead: the display stays lit, the screen saver and lock screen never arrive, and you are not logged out for being idle. It only takes effect while sleep prevention is holding the machine awake, so an idle Maestro still lets everything sleep.

<Warning>
On macOS, a lit display is how the OS decides someone is at the machine, and it parks discretionary background maintenance while that is true. Spotlight indexing, Photos analysis, XProtect scans, Time Machine thinning, and background updates all wait until the run finishes. That is the trade: an uninterrupted, still-signed-in session in exchange for deferred housekeeping.
</Warning>

### Platform Support

| Platform    | Support Level                 | Notes                                                                                                       |
| ----------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **macOS**   | Full support                  | Equivalent to running `caffeinate`. Check Activity Monitor → View → Columns → "Preventing Sleep" to verify. |
| **Windows** | Full support                  | Uses `SetThreadExecutionState`. Verify with `powercfg /requests` in admin CMD.                              |
| **Linux**   | Varies by desktop environment | Works on GNOME, KDE, XFCE via D-Bus. See notes below.                                                       |

### Linux Desktop Environment Notes

Sleep prevention on Linux uses standard freedesktop.org interfaces:

- **GNOME, KDE, XFCE**: Full support via D-Bus screen saver inhibition
- **Minimal window managers** (i3, sway, dwm, bspwm): May not work. These environments typically don't run a screen saver daemon.

**If sleep prevention doesn't work on Linux:**

1. Ensure `xdg-screensaver` is installed
2. Verify a D-Bus screen saver service is running
3. Some systems may need `gnome-screensaver`, `xscreensaver`, or equivalent

<Info>
On unsupported Linux configurations, the feature silently does nothing - your system will sleep normally according to its power settings.
</Info>

## WakaTime Integration

Maestro integrates with [WakaTime](https://wakatime.com) to track coding activity across your AI sessions. The WakaTime CLI is auto-installed when you enable the integration.

**To enable:**

1. Open **Settings** (`Cmd+,` / `Ctrl+,`) → **General** tab
2. Toggle **Enable WakaTime tracking** on
3. Enter your API key (get it from [wakatime.com/settings/api-key](https://wakatime.com/settings/api-key))

### What Gets Tracked

By default, Maestro sends **app-level heartbeats** - WakaTime sees time spent in Maestro as a single project entry with language detected from your project's manifest files (e.g., `tsconfig.json` → TypeScript).

### Detailed File Tracking

Enable **Detailed file tracking** to send per-file heartbeats for write operations. When an agent writes or edits a file, Maestro sends that file path to WakaTime with:

- The file's language (detected from extension)
- A write flag indicating the file was modified
- Project name and branch

File paths (not file content) are sent to WakaTime's servers. This setting defaults to off and requires two explicit opt-ins (WakaTime enabled + detailed tracking enabled).

### Supported Tools

File heartbeats are generated for write operations across all supported agents:

| Agent       | Tracked Tools                                           |
| ----------- | ------------------------------------------------------- |
| Claude Code | Write, Edit, NotebookEdit                               |
| Codex       | write_to_file, str_replace_based_edit_tool, create_file |
| OpenCode    | write, patch                                            |

Read operations and shell commands are excluded to avoid inflating tracked time.

### Activity Categories

Maestro assigns WakaTime categories based on how the session was initiated:

- **Interactive sessions** (user-driven) are tracked as `building`
- **Auto Run / batch sessions** are tracked as `ai coding`

This lets you distinguish time you spent actively directing agents from time the AI worked autonomously on your WakaTime dashboard.

## Storage Location

Settings are stored in:

- **macOS**: `~/Library/Application Support/maestro/`
- **Windows**: `%APPDATA%/maestro/`
- **Linux**: `~/.config/maestro/`

## Cross-Device Sync (Beta)

Maestro can sync settings, sessions, and groups across multiple devices by storing them in a cloud-synced folder like iCloud Drive, Dropbox, or OneDrive.

**Setup:**

1. Open **Settings** (`Cmd+,` / `Ctrl+,`) → **General** tab
2. Scroll to **Storage Location**
3. Click **Choose Folder...** and select a synced folder:
   - **iCloud Drive**: `~/Library/Mobile Documents/com~apple~CloudDocs/Maestro`
   - **Dropbox**: `~/Dropbox/Maestro`
   - **OneDrive**: `~/OneDrive/Maestro`
4. Maestro will migrate your existing settings to the new location
5. Restart Maestro for changes to take effect
6. Repeat on your other devices, selecting the same synced folder

**What syncs:**

- Settings and preferences
- Session configurations
- Groups and organization
- Agent configurations
- Session origins and metadata

**What stays local:**

- Window size and position (device-specific)
- The bootstrap file that points to your sync location

**Important limitations:**

- **Single-device usage**: Only run Maestro on one device at a time. Running simultaneously on multiple devices can cause sync conflicts where the last write wins.
- **No conflict resolution**: If settings are modified on two devices before syncing completes, one set of changes will be lost.
- **Restart required**: Changes to storage location require an app restart to take effect.

To reset to the default location, click **Use Default** in the Storage Location settings.
