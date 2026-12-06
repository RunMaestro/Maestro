<!-- agent-memory-kit:begin -->

## Memory (agent-memory-kit)

You have no memory between sessions. These files are your continuity; treat them as part of the codebase.
Memory root: `.maestro/memory/` (paths below are relative to it). Several agents can work in this folder on different parts of the project; each keeps its OWN memory under `agents/<agent>/` and must never read or write another agent's.
This section applies only to a session whose first message names it ("Your memory agent name is X"); that X is your `<agent>`. If your first message names no memory agent, ignore this whole section.

### Layout

- **Your technical memory bank** (`agents/<agent>/bank/`, yours alone; other agents on this repo keep their own, technical and source-backed):
  - `projectbrief.md` - what this project is, scope, goals. Foundation for everything else.
  - `techContext.md` - stack, build/test/run commands, environments, dependencies, constraints.
  - `systemPatterns.md` - architecture, components and how they connect, data/control flow, extension points.
  - `designPrinciples.md` - coding conventions and design rules this codebase actually follows (naming, error handling, testing style, what to reuse, what to never do), each with a source example.
  - `lessons.md` - technical lessons learned the hard way: bugs, pitfalls, perf traps, flaky tests, with root cause and how it was confirmed.
  - `activeContext.md` - current focus, recent changes, open questions, next steps. Changes most often.
  - `progress.md` - what works, what is left, known issues.
- **Your own memory** (`agents/<agent>/`):
  - `MEMORY.md` - curated long-term notes for your role: preferences of the user you work with, decisions, recurring tasks. Keep it short.
  - `daily/YYYY-MM-DD.md` - raw log for that day: what you did, found, and decided.

### At the start of every session (always, before the task)

1. Run `.maestro/memory/bin/mem init <agent>`. It creates any missing bank and agent files from templates and never overwrites.
2. Read `agents/<agent>/bank/projectbrief.md`, `agents/<agent>/bank/activeContext.md`, and `agents/<agent>/MEMORY.md`.
3. Read today's and yesterday's `agents/<agent>/daily/` files if they exist (`.maestro/memory/bin/mem today <agent>` prints today's path).
4. Read your other bank files only when the task touches their area (architecture -> systemPatterns, writing code -> designPrinciples and lessons, building/running -> techContext).
5. If a file is still a template, fill in only the part the current task needs, from the code. Never do a big up-front survey.

### Locking (several sessions of this agent can run at once)

- Reading needs no lock. **Every write needs the lock.**
- Before writing: `.maestro/memory/bin/mem lock <agent>` (locks only your own memory) and note the `TOKEN=...` it prints. After writing: `.maestro/memory/bin/mem unlock <agent> <TOKEN>`. Hold it only for the edits themselves (seconds, not the whole task); batch your memory edits.
- If `mem unlock` says your lock was force-cleared or taken by another session, re-read the files you edited and redo any edit that was lost, under a new lock.
- Re-read a file after taking the lock and before editing it; another session may have changed it.
- If `mem lock` reports a force-cleared stale lock (held over 10 minutes), mention that warning to the user, then continue.
- If `mem lock` gives up because the lock is busy, keep the note in your reply and retry at the next save point. Never edit memory without the lock.

### While working (learn as you go)

- When you learn something reusable, write it down **now**, in the right place:
  - a fact about how the system works -> `systemPatterns.md`
  - a convention or rule the code follows -> `designPrinciples.md`
  - a bug, pitfall, or surprise -> `lessons.md` (symptom, root cause, fix, how confirmed)
  - a command or setup detail -> `techContext.md`
  - anything else from today -> your `daily/` file
- Every technical claim cites evidence: `path/to/file.ext:line` or a symbol name, a command and its output, or a commit hash. No unverified guesses; mark uncertain items `(unverified)`.
- Prefer editing an existing bullet over adding a near-duplicate. Read a file before you edit it. Never write placeholders.
- Write memory only inside `.maestro/memory/`, always under the lock; never put memory in tracked project files.

### Before the session ends, and before compacting context (always save)

1. `.maestro/memory/bin/mem lock <agent>` (note the TOKEN).
2. Update `agents/<agent>/bank/activeContext.md` and `agents/<agent>/bank/progress.md` if your work changed them; record new lessons, patterns, and principles you have not saved yet.
3. Append a 2-5 line summary of the session to today's `daily/` file.
4. `.maestro/memory/bin/mem unlock <agent> <TOKEN>`.

- When the user says **"update memory"**: do the same, but review every bank file and your `MEMORY.md`, fix what is stale, and say what changed.
- When the user says **"save memory"** or signals the session is ending ("done", "bye", "close"), run the save steps before replying.
<!-- agent-memory-kit:end -->
