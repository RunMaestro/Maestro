---
title: Coworking
description: Let an agent read your terminal scrollback and inspect or drive your in-app browser tabs, through a per-agent MCP server you install per provider.
icon: users-viewfinder
---

Coworking closes the gap between what you can see and what your agent can see.

Your agent writes code and runs commands, but it cannot read the terminal tab where your dev server is throwing a stack trace, and it cannot look at the page it just told you to check. You end up copying output back into the chat by hand, which is slow and lossy and is exactly the kind of work you bought an agent to avoid.

With Coworking on, the agent asks for that context itself. It reads the terminal scrollback, looks at the page, and where you have allowed it, clicks and types.

Coworking is an [Encore Feature](/encore-features), off by default. It ships as the first-party **Coworking** plugin.

## Enabling Coworking

Open **Settings -> Plugins**, find **Coworking**, and enable it.

Enabling the feature is only half of it. The agent reaches Maestro through an MCP server that has to be installed into that provider's own config, which Maestro does for you from **Settings -> Coworking Setup**. Supported providers and where the entry goes:

| Provider      | Config file                                    |
| ------------- | ---------------------------------------------- |
| Claude Code   | `~/.claude.json`                               |
| Codex         | `~/.codex/config.toml`                         |
| OpenCode      | `~/.config/opencode/opencode.json` (XDG aware) |
| Factory Droid | `~/.factory/mcp.json`                          |

An [ACP Agent](./acp-agents) has no entry in its own config. Maestro keeps your choice in its own data folder and gives the server to the agent when a conversation opens, so a change applies to the next conversation you open. The row shows only while **ACP Agents** is on.

The setup pane shows install status per provider, and installing is reversible. Removing the entry is a supported action, not something you have to go hand-edit.

## What the agent can actually do

Seventeen tools, and they fall into two very different groups.

### Reading (no approval needed)

- `list_terminals`, `read_terminal` - see which terminal tabs exist and read their scrollback
- `list_browsers`, `read_browser`, `get_browser_url` - see which browser tabs are open, read the page, get the current URL

Reading is the half most people want. An agent that can read the terminal it just told you to run something in stops asking you to paste.

When you hand an agent an element with [Browser Design Mode](./browser-design-mode), the message names the tab by the same `browser:N` id these tools take, so the agent can re-read that element with `read_browser` or take a fresh `browser_screenshot` after it changes the code.

### Driving (opt in, per agent)

- `browser_navigate`, `browser_back`, `browser_forward`, `browser_reload`, `browser_stop`
- `browser_click`, `browser_type`, `browser_wait_for`
- `browser_new_tab`, `browser_close_tab`
- `browser_screenshot`
- `browser_eval`

## The safety model

This is the part worth reading carefully, because an agent driving a signed-in browser is a genuinely sharp tool.

**Browser interaction is off for every agent until you turn it on.** The setting is a list of agents that are allowed to interact, and it ships empty. Enabling the Coworking feature does not by itself let any agent click anything. Reading is available once the feature is on; driving is a second, separate, per-agent decision.

**On top of that, each agent has a confirm policy.** It decides which operations need your explicit per-call approval:

| Policy in Settings       | Behavior                                                                 |
| ------------------------ | ------------------------------------------------------------------------ |
| Risky only (`dangerous`) | Default. Ask before navigation, JavaScript, and opening or closing tabs. |
| Every action (`all`)     | Ask before every browser interaction.                                    |
| Fewer prompts (`off`)    | Ask before JavaScript. Actions other than typing run immediately.        |

**Typing has its own opt-in, off by default.** In **Settings -> Plugins -> Coworking Setup**, enable **Browser interaction** for a provider, then switch on **Allow typing without confirmation**. This lets that provider use `browser_type` in the permitted browser tabs of its own sessions, including on signed-in pages. Turning the switch off restores per-call confirmation for typing. Every action takes precedence and still asks before typing. This also applies to existing settings saved under the Fewer prompts policy.

**`browser_eval` always requires approval.** The typing permission covers the built-in field entry operation. Running arbitrary JavaScript in the page still requires its own approval on each call.

**Every interaction is audited.** Maestro writes a redacted audit line for each one. URLs are stripped of query string and fragment before they are recorded, page content is reduced to character counts rather than stored, and the file is created owner-only (`0600`). It is an audit trail, not a copy of your browsing.

## Reading a terminal from the agent's side

Once installed, the agent calls the tools itself. You can also read a terminal tab from the command line:

```bash
maestro-cli read-terminal
```

See the [CLI reference](/cli-reference) for the full flag list.

## Background browsers

Coworking scopes an agent to the browser tabs of its own session. The optional background webview host lets that agent reach those tabs while you are focused on another session. The host has a small LRU cap (2 by default) to limit hidden browser instances.

## Turning it off

Turning the feature off stops agents from reaching your terminals and browser tabs.

The MCP entry stays installed in the provider configs until you remove it from Coworking Setup, so switching the feature back on does not mean redoing setup. If you want it fully gone, uninstall from the setup pane as well.

Nothing about your terminals, tabs, or agents is destroyed by toggling the feature.

## What Coworking can reach

| Capability                                      | Why it needs it                                                                                                                  |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `settings:read`                                 | Re-read the Encore flag, the per-agent interaction toggles, the confirm policy, and the typing opt-in before serving any request |
| `agents:read`                                   | List installed agent CLIs and their config paths for setup status, and resolve the owning session at handshake                   |
| `fs:write` (`~/.claude.json`)                   | Install or remove the MCP server entry in the Claude Code config                                                                 |
| `fs:write` (`~/.codex/config.toml`)             | Install or remove the MCP server block in the Codex config                                                                       |
| `fs:write` (`~/.config/opencode/opencode.json`) | Install or remove the MCP server entry in the OpenCode config                                                                    |
| `fs:write` (`~/.factory/mcp.json`)              | Install or remove the MCP server entry in the Factory Droid config                                                               |

Note that the settings read happens **before every request**, not once at startup. Revoking an agent's interaction permission or tightening its confirm policy takes effect on the agent's next call rather than whenever something happens to restart.
