---
title: Memory Agents
description: Create an agent that keeps its own technical memory bank in the project, fills it as it works, and reads it back at the start of every session.
icon: book-open
---

A **Memory Agent** is a normal agent plus a memory of its own inside the project folder. It starts every session by reading what it learned before (the project brief, how the system fits together, the conventions the code follows, the lessons it learned the hard way, what it was working on), writes down new findings as it goes, and saves before it finishes. The memory is plain markdown under `.maestro/memory/`, so you can read and edit it like any other file.

It works with every provider. Claude Code agents get the memory rules from `CLAUDE.local.md`; every other provider gets them through the agent's New Session Message.

## Creating a Memory Agent

Open **New Agent** and choose the **Memory Agent** tile. It opens the same form as Manual Setup; fill it in as usual and create the agent. Before the agent exists, Maestro installs its memory into the working directory, so the agent's very first turn already finds its rules.

From the command line, add `--memory` to `create-agent`:

```bash
maestro-cli create-agent "API Tester" -d ~/code/api -t claude-code --memory
```

The reply carries a `memory` field with the memory name the agent uses. Read the agent back with `maestro-cli show-agent <id>`.

## What Gets Installed

| Path                                  | What it holds                                                                                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.maestro/memory/agents/<name>/bank/` | The agent's technical memory bank: `projectbrief.md`, `techContext.md`, `systemPatterns.md`, `designPrinciples.md`, `lessons.md`, `activeContext.md`, `progress.md` |
| `.maestro/memory/agents/<name>/`      | `MEMORY.md` (curated long-term notes) and `daily/YYYY-MM-DD.md` (a raw log per day)                                                                                 |
| `.maestro/memory/RULES.md`            | The memory rules, for providers other than Claude Code                                                                                                              |
| `.maestro/memory/bin/mem`             | The helper the agent runs: `init`, `lock`, `unlock`, `status`, `today`                                                                                              |
| `.maestro/memory/prompts/`            | The agent's heartbeat and dream prompts                                                                                                                             |
| `.maestro/memory/.kit/`               | The blank templates `mem init` builds an agent's memory from; refreshed by every install, never edited by hand                                                      |
| `CLAUDE.local.md`                     | The rules block, between `agent-memory-kit` markers (Claude Code agents only); the rest of the file is kept                                                         |
| `.maestro/cue.yaml`                   | Two subscriptions for this agent: a heartbeat on weekdays at 09:00, 13:00, and 17:00, and a nightly dream at 02:30                                                  |

`.maestro/memory/` and `CLAUDE.local.md` are added to the repository's `.git/info/exclude`, so they stay out of `git status` while git does not track them. An exclude does not hide a file git already tracks: if the project commits a `CLAUDE.local.md`, the rules block shows up as a change to it, so leave that block out of commits. The project's own `.maestro/` files stay visible to git.

## How the Agent Uses Its Memory

The New Session Message names the agent ("Your memory agent name is ...") and the rules do the rest:

- **At the start of a session** it runs `mem init <name>` (which creates any missing file from the templates and never overwrites one), then reads its brief, its active context, `MEMORY.md`, and today's and yesterday's daily logs. Other bank files are read only when the task touches their area.
- **While working** it writes down what it learns in the right file, each claim with evidence (`file:line`, a command and its output, or a commit).
- **Before the session ends** it updates its active context and progress, and appends a short summary to today's log.

Say **"save memory"** to make it save now, or **"update memory"** to have it review every file and fix what is stale.

Every write happens under a per-agent lock (`mem lock` / `mem unlock`): sessions of the same agent take it in turn, while different agents never wait on each other. The lock is advisory. It serializes sessions that follow the rules; nothing stops a write made without it. A lock held for more than 10 minutes counts as abandoned and is cleared with a warning, so a session that paused that long while holding it is no longer protected. It learns this at `mem unlock`, which refuses, and the rules tell it to re-read the files it edited and redo any edit that was lost.

## Several Agents in One Folder

Agents that share a working directory each get their own memory; nothing is shared between them. A Memory Agent's memory name comes from the agent's name. When that name is already taken in the folder, the new agent gets `<name>-2`, `<name>-3`, and so on. A name stays with the agent that claimed it, so after deleting an agent its memory folder stays and a new agent with the same name gets the next suffix; delete or rename the old folder to reuse the name.

A duplicated agent or a worktree child never inherits another agent's memory: the naming line is taken out of the New Session Message it copies.

## Heartbeat and Dream

The heartbeat (weekdays) compares the agent's active context and progress with the repository's real state and logs what changed. The nightly dream promotes what lasts from the past week's daily logs into the bank and `MEMORY.md`, checks that every cited file and symbol still exists, and merges duplicates. Both write only under `.maestro/memory/` and never touch code. They are [Maestro Cue](./maestro-cue) subscriptions bound to this agent's id, so they run only when **Settings > Encore Features > Maestro Cue** is on. Edit or remove them in the Cue modal like any other subscription.

If the project tracks `.maestro/cue.yaml` in git, these subscriptions land in that shared file with this machine's agent id. Leave them out of commits, or keep `cue.yaml` untracked.

## Limits

- **Local agents only.** The memory lives in the project folder on this machine, so a Memory Agent cannot run on an SSH remote and is never a Federation hosted agent. `create-agent --memory --ssh-remote` is refused before anything is created; the Memory Agent tile creates an SSH agent without memory and says so; Edit Agent and `update-agent` refuse to turn on SSH for a Memory Agent, or to give an SSH agent the naming line.
- **Desktop app only.** The headless host (`maestro-cli host`) cannot create a Memory Agent; `create-agent --memory` against it is refused and nothing is created.
- **macOS and Linux.** The installer needs bash; Windows is not supported yet.
- **File system.** Memory files are published with hard links and the lock guards are symlinks, so the project must be on a file system that supports both (APFS, HFS+, ext4, XFS, btrfs, and the like). FAT, exFAT, and some network shares do not; `mem init` stops with the reason.
- **A damaged `CLAUDE.local.md`.** When the file has a broken `agent-memory-kit` block (a missing begin or end marker), memory setup stops before it writes anything. The agent is still created, without memory, and Maestro says why. Fix the block by hand before you create another Memory Agent in that folder.
