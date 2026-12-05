Memory dream (consolidation) for agent `{{AGENT_NAME}}` (scheduled by Cue, no user present).

Follow the Memory rules in CLAUDE.local.md (or your session instructions). Scope: read the repository, write ONLY under `.maestro/memory/`, and only while holding this agent's lock: `.maestro/memory/bin/mem lock {{AGENT_NAME}}` (note the TOKEN it prints) ... `.maestro/memory/bin/mem unlock {{AGENT_NAME}} <TOKEN>`. If the lock stays busy, write nothing and reply `BUSY`. Start with `.maestro/memory/bin/mem init {{AGENT_NAME}}`. Do not edit code, run builds, install anything, commit, push, or contact anyone.

1. Read `agents/{{AGENT_NAME}}/daily/` files from the last 7 days and every `agents/{{AGENT_NAME}}/bank/` file.
2. **Promote** durable items out of the daily logs:
   - how the system works -> `agents/{{AGENT_NAME}}/bank/systemPatterns.md`
   - coding conventions and design rules -> `agents/{{AGENT_NAME}}/bank/designPrinciples.md`
   - bugs, pitfalls, surprises -> `agents/{{AGENT_NAME}}/bank/lessons.md` (symptom, root cause, fix, how confirmed)
   - commands and setup -> `agents/{{AGENT_NAME}}/bank/techContext.md`
   - role facts, user preferences, decisions -> `agents/{{AGENT_NAME}}/MEMORY.md`
3. **Verify** before keeping: every cited `path:line` or symbol must still exist (`git grep`, read the file). Fix moved references; mark unverifiable items `(stale?)` instead of deleting them.
4. **Deduplicate and compress**: merge near-duplicate bullets, keep `MEMORY.md` and `activeContext.md` short, never drop a lesson that still applies.
5. Do not rewrite daily files except to append `promoted: <file>` next to items you moved.
6. Append a "Dream" entry to today's daily file listing what was promoted, fixed, merged, or marked stale, and reply with that list (or `DREAM: nothing to consolidate`).
