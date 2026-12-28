---
title: Subagents
description: See which subagents a tab started, what each one was asked, what it did, and what it answered.
icon: network
---

A coding agent can hand parts of its work to **subagents**: helpers with their own prompt and their own context. Their work normally stays out of sight, and the tab shows only what the agent says about it afterwards. The Subagents plugin adds a tab to the Right Bar where you can look inside.

The plugin is off by default. Turn it on in **Settings** > **Plugins** > **Subagents**, or with `maestro-cli encore enable subagents`.

## The Subagents tab

The tab appears in the Right Bar, after **Auto Run**, as soon as the active AI tab has started a subagent. It stays while that conversation has any, running or finished, and goes away in a tab that has none. If it goes away while you look at it, the Right Bar shows **Files**.

Each row is one subagent: its status, its name, its type and model, and how long it ran. A subagent that another subagent started is indented under it. Click a row, or press `Enter` on it, to open:

- **Prompt** - the full text the subagent was given.
- **Steps** - every tool call it made and what came back, with the text it wrote in between.
- **Answer** - its final reply to the agent that started it.

`Up` and `Down` move between the rows. Several rows can be open at once.

| Status   | Meaning                                                                              |
| -------- | ------------------------------------------------------------------------------------ |
| Running  | It is working now.                                                                   |
| Finished | It gave its answer.                                                                  |
| Failed   | It ended in an error.                                                                |
| Stopped  | It was cut off: you stopped the turn, the agent stopped the task, or the turn ended. |
| Unknown  | Its turn is over, and Maestro could not read how it ended.                           |

A subagent that runs in the background works in the same process as the agent's turn, so it cannot outlive that turn. By default Maestro turns background work off in Claude Code. If you turn it on (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=0`), what happens to a subagent that is still at work when the agent has given its reply depends on how the turn runs:

- With `claude --print`, the turn stays busy until the subagent finishes.
- In the Claude TUI, the turn ends a few seconds after the reply, and the subagent is cut off. It shows as **Stopped**.

### Opening it

- Press `Opt+Cmd+Shift+S` on macOS, or `Alt+Ctrl+Shift+S` on Windows and Linux.
- Choose **Go to Subagents Tab** in the command palette (`Cmd+K` / `Ctrl+K`).
- On macOS, choose **View** > **Subagents**.

In a tab with no subagents, a short message says so.

## Running counts

While subagents run, a small number shows how many: on the agent's row in the Left Bar, and on the AI tab that started them. It is gone when they are done.

## Which providers

| Provider    | What you see                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| Claude Code | Everything above, nested subagents included. The text comes from Claude Code's own transcripts.              |
| Grok CLI    | The subagents and the tool calls Grok reports while it works. Grok keeps no transcript for each one to read. |

Other providers do not report their subagents, so the tab does not appear for them.

For an agent on an [SSH remote](./ssh-remote-execution), Maestro reads the transcripts on the remote. If it cannot, the tab says why and offers **Retry**: what you see then is what the tab itself holds, where long text is cut. An agent hosted on another machine through [Federation](./federation) shows what its tab holds, because the transcripts are on its host.

## From the command line

Agents and scripts read the same list through [`maestro-cli`](./cli):

```bash
maestro-cli subagents list                       # the active tab of the active agent
maestro-cli subagents list --agent <agent-id>    # the active tab of another agent
maestro-cli subagents list --tab <tab-id> --json
maestro-cli subagents show <subagent-id>         # its prompt, steps, and answer
```

A unique prefix of an id is enough. While the plugin is off, the commands say how to turn it on and exit with an error.
