# agent-memory-kit

Persistent, learn-as-you-go memory for coding agents (Claude Code, Codex) run from Maestro or directly.
Combines OpenClaw-style memory (per-agent daily logs + curated MEMORY.md, consolidation) with a
Cline-style technical memory bank (project brief, tech context, system patterns, design principles,
lessons, active context, progress), plus a lock for concurrent sessions and Maestro Cue schedules
for a heartbeat and a nightly "dream".

## Install into a project

    ./install.sh <project-dir> <agent-name> [--provider claude|codex] [--agent-id <maestro-uuid>]
                 [--no-cue] [--heartbeat 09:00,13:00,17:00] [--dream 02:30]

Creates (git-excluded via .git/info/exclude, anchored at the project's place in the repository: .maestro/memory/ and CLAUDE.local.md; the project's own .maestro/ files, cue.yaml included, stay visible to git):
<project>/CLAUDE.local.md generic memory rules block (Claude Code loads it every session)
<project>/.maestro/memory/RULES.md the same rules, for Codex and any other agent
<project>/.maestro/memory/agents/<name>/ that agent's OWN memory: bank/\*.md (technical memory
bank), MEMORY.md, daily/YYYY-MM-DD.md, .lock
<project>/.maestro/memory/bin/mem init / lock / unlock / status / today
<project>/.maestro/memory/.kit/ the blank templates `mem init` builds an agent's memory from
(bank/\*.md, agent/MEMORY.md); refreshed by every install, never edited by hand
<project>/.maestro/memory/prompts/ <name>-heartbeat.md, <name>-dream.md
<project>/.maestro/cue.yaml heartbeat (weekdays) + dream (nightly) subscriptions

Agents sharing a folder work on different parts of the project, so nothing is shared between
them: each agent learns its name from its New Session Message ("Your memory agent name is X",
printed by the installer, or applied with --agent-id <uuid> --apply-session-message).

## Lock

Per agent: `mem lock <agent>` (prints TOKEN=...) / `mem unlock <agent> <token>` (atomic mkdir at agents/<agent>/.lock), so
parallel sessions of the SAME agent take turns writing, while different agents never block.
The lock is advisory: it serializes sessions that follow the rules, and nothing stops a write made
without it. A lock older than 10 minutes (MEM_LOCK_STALE_SECS) counts as abandoned and is
force-cleared with a warning on stderr and in agents/<agent>/lock-warnings.log, so a holder that
paused that long is no longer protected; it learns this at `unlock`, which refuses, and the rules
tell it to re-read and redo its edits. Taking, releasing and reclaiming the lock happen under a
short guard (cleared only when the process holding it is gone; every removal of the guard is
serialized, so a clearer never removes a guard a new session just took). The installer refuses symlinks inside the project and
never writes outside it.

## Session lifecycle (enforced by the rules block)

start: `mem init <agent>`, read brief + activeContext + MEMORY.md + today/yesterday daily
work: write lessons/patterns/principles as learned, under the lock, with file:line evidence
end: lock, update activeContext/progress, append daily summary, unlock ("save memory")

## Cue

Enable Settings > Encore Features > Maestro Cue. Pass --agent-id so runs target one agent when
several agents share a folder (find it with `maestro-cli list agents`).

## Notes

- Memory files are published with hard links (all or nothing, never replacing a file), so the
  project must be on a file system that supports them: APFS, HFS+, ext4, XFS, btrfs and the
  like. FAT and exFAT (including a Linux vfat mount) and some network shares (SMB) do not;
  `mem init` stops there with the reason. Locks are symlinks, so the folder must allow those.
- install.sh exits 3 when it stops on a failure of its own (nothing it started is still
  running) and 128+N when a step was killed by signal N. Maestro gives the reserved memory
  name back only after exit 3, when the installer could not be started, or when writing
  CLAUDE.local.md failed; after a timeout it keeps the name, since a step may still be writing.

- If the project tracks `.maestro/cue.yaml` in git, the memory subscriptions land in that shared
  file with this machine's agent ids and prompt files under the git-excluded memory folder.
  Leave those entries out of commits (or keep cue.yaml untracked); teammates would otherwise see
  missing-prompt warnings.
- A Memory Agent whose creation is refused in the app gives its reserved name back.
  `maestro-cli create-agent --memory` keeps it whenever no agent id comes back, since it cannot
  tell a refusal from an answer that came too late (the agent may still be created). A
  reservation whose agent was created but never bound (the app quit in between) stays taken,
  since an agent may already use it.

- Maestro's Memory Agent writes the Cue subscriptions itself through the Cue engine's YAML
  merge (installer run with --no-cue --no-claude-local). That merge keeps every subscription
  and setting but, like every Cue writer, drops YAML comments other than the leading header.
- A memory name stays owned by the agent that claimed it (`agents/<name>/.agent-id`). After
  deleting that agent, a new agent with the same name gets `<name>-2`; delete or rename the old
  folder to reuse the name.
