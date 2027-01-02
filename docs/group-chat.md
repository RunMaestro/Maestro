---
title: Group Chat
description: Coordinate multiple AI agents in a single conversation with a moderator AI.
icon: comments
---

Group Chat lets you coordinate multiple AI agents in a single conversation. You appoint one agent as the **moderator** and hand it your question; it orchestrates the discussion from there, routing to the right agents, following up when an answer is thin, and synthesizing what comes back.

The point of a Group Chat is that you are **delegating the moderating**. In an ordinary chat you can [`@mention`](./cross-agent-mentions) other agents too, but each mention is a single-turn consult and you are the one who keeps the conversation going. A moderator acts as your fiduciary in that job, wrangling the agents to work together across as many turns as the question needs. For a side-by-side overview of both approaches, see [Agent Collaboration](./agent-collaboration).

![Group chat](./screenshots/group-chat.png)

<Tip>
  Just need a quick one-off answer from another agent? [Cross-Agent Mentions](./cross-agent-mentions) let you `@mention` an agent inline from any chat. That answer arrives once and stops there: no moderator, no shared room, and no second round unless you type it. Reach for Group Chat when the agents need to deliberate together over several turns.
</Tip>

## When to Use Group Chat

- **Cross-project questions**: "How does the frontend authentication relate to the backend API?"
- **Architecture discussions**: Get perspectives from agents with different codebase contexts
- **Comparative analysis**: "Compare the testing approach in these three repositories"
- **Knowledge synthesis**: Combine expertise from specialized agents
- **Cross-machine collaboration**: Coordinate agents running on different machines via [SSH Remote Execution](./ssh-remote-execution)

## How It Works

1. **Create a Group Chat** - Use keyboard shortcut `Opt+Cmd+G` / `Alt+Ctrl+G`, click "+ New Chat" in the Group Chats section of the sidebar, or use Quick Actions (`Cmd+K` / `Ctrl+K`)
2. **Select a moderator** - Choose which AI agent (Claude Code, OpenCode, or Codex) will coordinate the conversation. Click **Customize** to open **General**, **Harness**, **Models**, and **SSH** for the moderator. Environment variables live under **Harness**; Cancel discards changes in Customize (`Cmd+Shift+[` / `]` steps through the tabs)
3. **@mention agents** - In your message, @mention any Maestro session (e.g., `@Frontend`, `@Backend`). Agents are automatically added as participants when mentioned.
4. **Send your question** - The moderator receives it first and decides how to proceed
5. **Moderator coordinates** - Routes to relevant agents via @mentions, can make multiple rounds
6. **Agents respond** - Each agent works in their own project context
7. **Moderator synthesizes** - Combines responses into a coherent answer

<Tip>
  Agents are automatically added as participants when you or the moderator @mention them. You don't need to pre-configure participants - just @mention any active Maestro session by name.
</Tip>

## The Moderator's Role

The moderator is an AI that controls the conversation flow:

- **Direct answers**: For simple questions, the moderator responds directly
- **Delegation**: For complex questions, @mentions the appropriate agents
- **Follow-up**: If agent responses are incomplete, keeps asking until satisfied
- **Synthesis**: Combines multiple agent perspectives into a final answer

The moderator won't return to you until your question is properly answered - it will keep going back to agents as many times as needed. That is the capability you are buying, and it is the one thing a [Cross-Agent Mention](./cross-agent-mentions) cannot do: a mention is answered in a single turn, so every round after the first is yours to drive.

Participants do not see each other's replies automatically. The moderator decides who hears what, quoting an earlier agent's answer forward when a later one needs it, which is why a Group Chat produces a coordinated result rather than several agents talking past each other.

## Example Conversation

```
You: "How does @Maestro relate to @RunMaestro.ai?"

Moderator: "Let me gather information from both projects.
            @Maestro @RunMaestro.ai - please explain your role in the ecosystem."

[Agents work in parallel...]

Maestro: "I'm the core Electron desktop app for AI orchestration..."

RunMaestro.ai: "I'm the marketing website and leaderboard..."

Moderator: "Here's how they relate:
            - Maestro is the desktop app (the product)
            - RunMaestro.ai is the website (discovery and community)
            - They share theme definitions for visual consistency

            Next steps: Would you like details on any specific integration?"
```

## Remote Agents in Group Chat

Group Chat works seamlessly with [SSH Remote Execution](./ssh-remote-execution). You can mix local and remote agents in the same conversation:

![Group Chat with Remote Agents](./screenshots/group-chat-over-ssh.png)

**Supported configurations:**

- Local moderator with remote participants
- Remote moderator with local participants
- Any mix of local and remote agents
- Agents spread across multiple SSH hosts

Remote agents are identified by the **REMOTE** pill in the participant list. Each agent works in their own environment - the moderator coordinates across machines transparently.

**Use cases for remote Group Chat:**

- Compare implementations across development and production environments
- Get perspectives from agents with access to different servers
- Coordinate changes that span multiple machines
- Synthesize information from agents with different tool installations

## Agent Availability

An agent brought into a group chat runs as its own process, in that agent's own working directory. If you are already talking to that agent in its own tab, two processes end up editing the same files at once.

**Only work with agents that are free** controls what happens then. It is on by default, and you set it when you create a group chat (or later, through Edit):

| Setting          | Behavior                                                                                                                                                                                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **On** (default) | The moderator holds the request for any agent that is busy - with your own conversation, an Auto Run, or a CLI run - and sends it as soon as that agent is free. It posts a note in the chat naming who it is waiting for. Other agents still get their work now. |
| **Off**          | The moderator hands work to an agent even while it is working. Two processes can edit the same files, overwrite each other, and leave both conversations acting on stale state.                                                                                   |

<Warning>
  Turn this off only when you know the work cannot collide - separate worktrees, separate projects, or read-only questions. There is no lock behind it; it is your judgment doing the work.
</Warning>

When an agent is busy, the chat shows a line like:

```
⏳ Waiting for @Backend - that agent is busy with their own work right now.
```

The turn stays open while it waits, and the request is delivered the moment that agent finishes. If the
agent is still busy after 15 minutes, the chat says so and the turn moves on without it.

## Tips for Effective Group Chats

- **Name agents descriptively** - Agent names appear in the chat, so "Frontend-React" is clearer than "Agent1"
- **Be specific in questions** - The more context you provide, the better the moderator can route
- **@mention explicitly** - You can direct questions to specific agents: "What does @Backend think?"
- **Let the moderator work** - It may take multiple rounds for complex questions
- **Mix local and remote** - Combine agents across machines for maximum coverage
- **Hyphenated names for spaces** - If your session name has spaces, use hyphens in @mentions (e.g., `@My-Project` for "My Project")
- **Renaming is safe** - A participant stays linked to its agent by ID, so renaming the agent does not break the chat. Mention it by its old or new name, or by its full agent ID (`@8dac9050-cc32-4bfa-a0e3-33bd62d8a503`)
- **Add without a mention** - `maestro-cli group-chat add <chat> <agent>` adds an agent by ID, ID prefix, or name

## Managing Group Chats

Right-click on a group chat in the sidebar to access the context menu:

| Action             | Description                                                                                    |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| **Edit**           | Change the moderator agent or its settings (CLI args, path, environment variables, SSH remote) |
| **Rename**         | Change the group chat name                                                                     |
| **Mark as Unread** | Put the red unread dot on the chat until you open it again (**Mark as Read** clears it)        |
| **Delete**         | Remove the group chat and its conversation history                                             |

## Input Features

The Group Chat input supports the same features as direct agent conversations:

- **Read-only mode** - Toggle to prevent agents from modifying files (participants receive the mode flag)
- **Image attachments** - Attach images to include in your message. Only when the moderator's provider can read images: otherwise the Attach Image button is hidden, a pasted or dropped image is refused with a warning, and a message with staged images is not sent until you remove them or switch to a moderator that can read them
- **@mention pills** - An `@mention` of an agent becomes a pill as you type, the same as in an agent's composer
- **Prompt Composer** - Open the full prompt composer with `Cmd+Shift+P` / `Ctrl+Shift+P`
- **Enter/Cmd+Enter toggle** - Switch between send behaviors
- **Message queuing** - Messages are queued if the moderator or agents are busy
- **Quit when idle** - When you choose **Quit when idle** in the quit confirmation, the room composer shows the same waiting pill as an agent's composer, and a busy room counts as work still running
- **Phone layout** - On a phone the room composer starts folded behind a handle. The handle shows a pulsing dot while the room is busy and a pencil when you have unsent text or images. Tap or swipe up to open it, tap or swipe down to fold it

### The message queue

A message you send while the chat is busy waits in the queue until the moderator
is free. The queue belongs to the chat, not to the window you typed in, so:

- It is the same queue on every device. Something queued from your phone shows up
  on the desktop and is sent from there.
- It survives a reload, a closed browser tab, and quitting the app. A queue left
  over from a previous session comes back **paused**, so relaunching Maestro does
  not start a moderator just to flush it.
- **Stop All pauses it.** Nothing queued is sent until you press Resume, so
  stopping the room does not immediately restart it.
- If a message cannot be sent, it is **kept**, not dropped. The chat pauses and
  says why, and the same failing send is not retried on its own. Fix the cause and
  press **Resume**.

You can reorder queued messages by dragging them, or remove one you no longer
want. The message currently being handed to the moderator is marked
"Sending, cannot remove", because it has already left.

### Steering a running round

While a round runs, a queued message carries a **Steer** button. Steering types
the message into a turn that is already running, so the room can change course
without waiting for the round to end. A steer goes to exactly one turn:

- **The moderator**, when its turn is running. It is the router, so a steer can
  still change who it @mentions.
- **One working participant**, otherwise: the one the message @mentions, or the
  only one working when it mentions nobody. With several agents working, a
  message must @mention the one to steer. A mention of an idle agent is a
  routing request only the moderator can act on, so that message stays queued
  for it.

A steered message is recorded in the chat as yours, headed **Steered to** with
the turn that took it, so the moderator's summary and every later turn see it.
A line joins it to the message above it, as in an agent's own chat.
If the turn ends before it takes the message, the message goes back to the
front of the queue. Every round turn runs on a transport that takes a steer when
its provider has one, without changing the token source: a Claude Code turn on
the API token source runs on the Claude Agent SDK, one on the TUI token source
runs on maestro-p (locally, or on an SSH remote whose maestro-p is current), a
Codex turn runs on `codex app-server` (locally or over SSH), and Copilot-CLI,
Hermes, Pi, and Oh My Pi run on their native adapters. The native adapters run on
this computer only, so those providers are not steerable on an SSH remote. A
message with images, or one that starts with `/` or `!`
(including `!autorun` and `!commit`), is not steerable, and a read-only message
steers only into a read-only round. A message held after a send that may not
have arrived stays held until you press **Resume**. When a steer is refused, the
message stays queued and a notice says why.

**Steer Running Turn** (`Opt+Cmd+Enter`, or Quick Actions) steers the draft in
the room composer, or the newest queued message when the draft is empty. A draft
the round cannot take is queued instead. **Edit Last Queued Message**
(`Cmd+Shift+E`) opens the newest queued message for editing, as the pencil on its
card does.

From the CLI, `maestro-cli group-chat steer <chat> "<message>"` steers new text,
and `--item <id>` steers a queued message (the ids are in `group-chat status`).
`maestro-cli group-chat edit <chat> --item <id> "<text>"` replaces a queued
message's text.

A group chat on a headless host (`maestro-cli host`, with no desktop app) can be
steered too, with `maestro-cli group-chat steer <chat> "<message>"`. The same
rules apply, with these differences:

- Only new text can be steered. A headless room has no queue (a send is refused
  while a round runs), so `--item` and `group-chat edit` are refused with that
  reason.
- A Claude Code turn that runs through maestro-p on the host takes a steer. The
  host refuses any other turn and the CLI prints its reason.
- When no turn takes the steer, the room says so, and the message is not
  queued.

## Staged Workflows

Some requests are a sequence: first review, then fix, then publish. Describe the
order ("have Alice and Bob review, then Carol merges") and the moderator proposes
a **plan** instead of starting work: a walkthrough, a diagram, and a numbered
list of stages, each with its agents. Nothing runs until you approve it.

- **Start** the plan with the **Start** button on the strip above the composer,
  or type `go`.
- **Change** it yourself: click the plan's title on the strip to open its stages,
  then edit, move, remove, or add one. Or tell the moderator what to change; it
  answers with a revised plan, which again waits for you.
- **Drop** it with **Discard**, or type `cancel`.

Click the strip's title at any time to read every stage in full: its agents, its
instruction, its expected output, and its result once it finishes. While the
workflow runs you can still change the stages that have not started. A stage that
is running or finished is fixed; to redirect the running one, message the
moderator. Each change is noted in the chat.

Once started, the stages run one at a time. The moderator engages only the
current stage's agents, and the strip shows which stage is running. When a
stage's agents finish, the moderator hands their results to the next stage. A
long result is saved to a file in the chat's folder, and the next stage is given
its path. A stage can also run an agent's Auto Run document. The workflow ends
when the last stage completes, when a stage fails, or when you press **Cancel**.
The strip then shows the result until your next message. Press its **X** to
dismiss it sooner; a dismissed result stays hidden after a restart, and the next
plan shows its own strip.

A plan made in read-only mode runs read-only. The plan is saved with the chat, so
quitting Maestro does not lose it: send another message to continue the stage.
Stopping the room stops the agents but keeps the plan, so you can continue or
cancel it.

From the CLI, `maestro-cli group-chat workflow <chat>` shows the plan and its
stages, `--approve` starts it, `--cancel` ends it, and `--dismiss` hides a
finished run's strip. `maestro-cli group-chat stage <chat> [stage]` prints the
stages in full, and changes one that has not started:

```bash
maestro-cli group-chat stage "Release" 3                          # read stage 3
maestro-cli group-chat stage "Release" 3 --instruction "Run the full suite"
maestro-cli group-chat stage "Release" 3 --move 2
maestro-cli group-chat stage "Release" --add --name "Publish" --agent Carol --instruction "Publish it"
```
