---
title: ACP Agents
description: Run any coding agent that speaks the Agent Client Protocol, from a preset or from a command you supply.
icon: plug
---

The [Agent Client Protocol](https://agentclientprotocol.com) (ACP) is an open standard for talking to a coding agent. An agent that supports it can run in Maestro without a provider built for it. You supply the command that starts the agent, and Maestro asks the agent what it can do.

ACP Agents is a **beta** feature, and it is off by default.

<Note>
When Maestro has its own provider for an agent, such as Claude Code, Codex, OpenCode or Copilot-CLI, use that provider. It supports more. Use an ACP Agent when there is no provider, or when you need ACP itself.
</Note>

<Warning>
The command runs with your own permissions. It can read and change every file that you can, and Maestro does not sandbox it. Use only a command you trust.
</Warning>

## Turn it on

Open **Settings → Plugins**, open **ACP Agents**, and turn on **Enable**. From the command line:

```bash
maestro-cli encore enable acp-agents
```

When you turn it off, your ACP agents stay in the Left Bar but do not run. They say why, and they work again when you turn the feature back on.

## Add an agent

1. **Install the agent and sign in to it,** with its own commands. Maestro does not download, install or sign in to an ACP agent for you.
2. Open **New Agent** and choose **ACP Agent** as the provider.
3. Choose a preset, or keep **Custom command** and fill in the two fields yourself.
4. Press **Test Connection**.
5. Create the agent.

The **ACP Agent** provider says "Needs Command" until it has an executable. The same settings are in **Edit Agent** and in the New Agent Wizard.

### Presets

A preset fills in the command and shows how to install and sign in to that agent. You can edit both fields afterwards.

| Preset                     | Id                 | Command            | Notes                                        |
| -------------------------- | ------------------ | ------------------ | -------------------------------------------- |
| Claude Agent (ACP adapter) | `claude-agent-acp` | `claude-agent-acp` | Maestro has its own Claude Code provider     |
| Codex (ACP adapter)        | `codex-acp`        | `codex-acp`        | Maestro has its own Codex provider           |
| Gemini CLI                 | `gemini-cli`       | `gemini --acp`     |                                              |
| GitHub Copilot             | `github-copilot`   | `copilot --acp`    | Maestro has its own Copilot-CLI provider     |
| Goose                      | `goose`            | `goose acp`        |                                              |
| Kimi Code                  | `kimi-code`        | `kimi acp`         |                                              |
| Kiro CLI                   | `kiro`             | `kiro-cli acp`     |                                              |
| OpenCode                   | `opencode`         | `opencode acp`     | OpenCode 2. Maestro has its own provider too |

A preset means that the vendor documents the command. It does not mean that Maestro has tested the agent.

### Custom commands

- **Executable** is a name on your `PATH` or a full path. Put only the program here.
- **Arguments** must start the agent in ACP mode, often `acp` or `--acp`. The agent's own documentation tells you which.
- **Environment Variables** reach the agent, for example an API key.

Maestro talks to the program over its standard input and output, and supports ACP version 1. If the program prints ordinary text instead, it did not start in ACP mode: check the arguments.

When the executable cannot be found, the dialog says so. **Check Again** looks once more after you install it.

### Test the connection

**Test Connection** starts the agent once, opens an empty session in a temporary directory, lists what the agent can do, and stops it. It sends no message, so it uses none of your plan.

A ✓ marks what the agent supports. Token usage, cost and slash commands can be "not known before its first message", because some agents show them only in a conversation.

If the test fails, it shows the reason: the program was not found, it needs a sign-in, it speaks another protocol version, or it did not answer in time.

### From the command line

```bash
maestro-cli acp presets                          # the presets, with install and sign-in hints
maestro-cli acp check --acp-preset opencode      # test a preset
maestro-cli acp check --custom-path my-agent --custom-args "--acp"
maestro-cli create-agent "My Agent" --cwd ~/project --type acp --acp-preset opencode
maestro-cli acp check <agent-id>                 # test a saved agent
maestro-cli show agent <agent-id> --json         # what the agent reported, under "acp"
```

`maestro-cli acp check` needs the Maestro desktop app to be running. `--custom-path` and `--custom-args` win over the preset.

## What depends on the agent

ACP makes most features optional, so two ACP agents can differ. Maestro offers a feature only after the agent reports it, from **Test Connection** or from its first turn. Until then the feature counts as not supported.

| Feature                             | Works when the agent                                                               |
| ----------------------------------- | ---------------------------------------------------------------------------------- |
| Chat, thinking, tool calls, plan    | Always. Thinking and plans show when the agent sends them                          |
| Permission requests (Standard mode) | Asks. Maestro shows every request it gets                                          |
| Images in your message              | Accepts images                                                                     |
| Model and effort pickers            | Offers a choice of models or of thinking levels                                    |
| Mode picker                         | Has two or more modes. The agent names them. `maestro-cli tab mode` does the same  |
| Slash commands                      | Lists its commands                                                                 |
| Additional Directories              | Supports them, and every granted directory allows writing                          |
| Continue a conversation later       | Can load or resume a session                                                       |
| Agent Sessions browser              | Can both list and load its sessions                                                |
| Token counts, context window        | Reports them. Otherwise Maestro says "Not reported"                                |
| Cost                                | Reports it. Maestro estimates a price only for a model whose price it knows        |
| Read-Only mode                      | Uses a preset that names a read-only mode, and offers that mode. Today: Codex only |

Auto Run, playbooks, Cue, group chat, cross-agent mentions, tab naming, Director's Notes, context transfer and the wizards all work with an ACP Agent. Director's Notes uses one only when you pick it yourself. Each background turn gets a new process and a new session, so it never writes into your chat.

### Conversations and processes

Each chat tab keeps its agent process between turns. An idle process closes after 30 minutes, or after 24 hours when the agent cannot reopen a conversation. At most 10 stay open, not counting turns that are running.

When the process is gone, your next message reopens the conversation if the agent can do that. If it cannot, a new session starts, and the tab says that the earlier context is gone. The transcript in Maestro stays in both cases.

## Permission modes

| Mode            | What Maestro does                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| **Standard**    | Shows you each request, and answers with the option you pick                                              |
| **Full Access** | Allows each request. When a request has no single way to allow it, such as a choice of plans, it asks you |
| **Read-Only**   | Puts the agent in its read-only mode before the prompt, and denies each request                           |

When nobody is there to answer, as in Auto Run or Cue, a request that needs an answer is denied.

<Warning>
Maestro can answer only the requests that an agent sends. ACP has no way to stop an agent that acts without asking, and no read-only setting that Maestro can enforce. Read-Only is the agent's own promise.
</Warning>

Two cases to know about:

- **Cue runs from outside events.** A Cue subscription on a `github.*` or `webhook.received` trigger carries text that another person wrote. In `standard` every permission request is denied, but an agent that acts without asking is not stopped. Set `permission_mode: readonly` on such a subscription. The run then ends before the prompt when the agent has no read-only mode. See [Cue Safety](./maestro-cue-safety).
- **Group chat moderators.** The moderator should only read and route. An ACP moderator has no preset, so Maestro cannot set a read-only mode: it runs with every request denied. The moderator also needs its own command, and it gets no images.

## SSH remotes

An ACP Agent can run on an [SSH remote](./ssh-remote-execution). Choose the remote in **New Agent** or **Edit Agent**, as for every other provider.

- **Install the agent and sign in to it on the remote.** The command and the working directory are the remote's.
- **Test Connection** runs on the remote too. Maestro keeps what the agent can do for each remote apart.
- **Plugin tools and Coworking do not reach a remote agent,** because they run on your computer. The chat says so.
- **A lost connection ends the turn.** [Keep Turns Running When the Connection Drops](./ssh-remote-execution#keep-turns-running-when-the-connection-drops) does not cover ACP agents.

## Coworking and plugin tools

Maestro gives its own MCP servers to a local ACP Agent when a chat opens its conversation, and writes nothing into the agent's configuration. The tools of your plugins go to every local ACP Agent. [Coworking](./coworking) goes to them when you install it for **ACP Agent** in its settings. An agent can refuse the servers. It then runs without them, and the chat names what is missing.

The agent can also start the MCP servers from its own configuration. If you installed Coworking in both places, it gets the same tools twice.

## Limits

- **No steering.** ACP version 1 cannot add a message to a running turn. Your message waits in the queue, or you press **Stop** and send it.
- **No enforceable read-only mode.** See [Permission modes](#permission-modes).
- **No read-only directory grants.** ACP opens a directory whole. A turn does not start while a row in Additional Directories has write access off.
- **No cost or token counts unless the agent reports them.** Maestro shows "Not reported", never a zero it made up.
- **No history unless the agent offers it.** The Agent Sessions browser says why a list is empty. ACP gives no time for a message and no message count, so the browser does not show them. Open tabs and the History panel do not depend on the agent.
- **No `/btw`.** A side question is a Claude Code feature.
- **No Memory Viewer and no plan quotas.** The protocol does not describe either one.
- **Images from the agent are named, not drawn.** You see the name, the type and the size.
- **Not on a headless host.** `maestro-cli host` does not run chats or group chats of an ACP Agent. The desktop app, `maestro-cli send`, playbooks and Cue do.

## Troubleshooting

| What you see                                 | What to do                                                                                                       |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| "ACP Agents is turned off"                   | Turn it on in **Settings → Plugins**                                                                             |
| The program was not found                    | Install the agent, or enter its full path. For an SSH agent, install it on the remote                            |
| Ordinary text instead of ACP                 | The arguments do not start ACP mode. Check the agent's documentation                                             |
| The agent needs a sign-in, or refuses        | Sign in with the agent's own command, in a terminal on the computer where it runs. Some plans do not include ACP |
| No model picker, or no image button          | Send a first message, or run **Test Connection**. If it stays away, the agent does not offer it                  |
| A notice that the saved model is not offered | The agent no longer lists that model. Pick another one in the composer                                           |
