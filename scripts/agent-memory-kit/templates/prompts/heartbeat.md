Memory heartbeat for agent `{{AGENT_NAME}}` (scheduled by Cue, no user present).

Follow the Memory rules in CLAUDE.local.md (or your session instructions). Scope: read the repository, write ONLY under `.maestro/memory/`, and only while holding this agent's lock: `.maestro/memory/bin/mem lock {{AGENT_NAME}}` (note the TOKEN it prints) ... `.maestro/memory/bin/mem unlock {{AGENT_NAME}} <TOKEN>`. If the lock stays busy, write nothing and reply `BUSY`. Start with `.maestro/memory/bin/mem init {{AGENT_NAME}}`. Do not edit code, run builds, install anything, commit, push, or contact anyone.

1. Read `agents/{{AGENT_NAME}}/bank/activeContext.md`, `agents/{{AGENT_NAME}}/bank/progress.md`, and today's/yesterday's `agents/{{AGENT_NAME}}/daily/` files.
2. Compare them with the repository's real state: `git status --short`, `git log --oneline -15`, current branch.
3. Update `agents/{{AGENT_NAME}}/bank/activeContext.md` (current focus, recent changes, next steps) and `agents/{{AGENT_NAME}}/bank/progress.md` where they no longer match the repo. Cite commits.
4. Append a short heartbeat entry to `agents/{{AGENT_NAME}}/daily/<today>.md`: what changed since the last entry, anything that needs the user's attention.
5. If nothing changed, write nothing and reply exactly `HEARTBEAT: no change`. Otherwise reply with a 3-line summary.
