# Maestro agent entry point

This file is short so Codex can load it in full. `CLAUDE.md` holds the detailed project guidance. Read the relevant sections of that file and the focused guides below before work in that area. Do not assume Codex loaded linked files automatically.

## Before changing code

- Keep the task at the requested scope. State material assumptions and conflicts; proceed when the choice is cheap to reverse.
- Search for an existing utility, hook, component, type, or test helper before adding one. Start with `npm run -s utils:find -- <word>`, which searches the index of canonical utilities, then `docs/agent-guides/` and the "Before Writing New Code" section of `CLAUDE.md`.
- Before building a feature, read the plugin list, `FIRST_PARTY_PLUGIN_DEFINITIONS` in `src/shared/plugins/first-party.ts`. If a plugin already does part of the job, extend it instead of building a second version.
- For changes to an agent or tab setting, read `docs/agent-guides/FEDERATION.md` when this branch has it, and decide whether the setting is shared, personal, or machine specific.
- For provider integration, read `PROVIDER-SUPPORT.md`. For IPC, state, UI, process, CLI, and test work, use the matching guide in `docs/agent-guides/`.
- For Cue, plugins, settings, and platform work, use the matching `CLAUDE-*.md` guide listed in `CLAUDE.md`. Other domains (voice, stats, group chat, peers) have a guide in `docs/agent-guides/`.

## Product invariants

- Every new UI action needs a `maestro-cli` path that uses the same implementation and reports a verifiable result. Record coverage in `docs/agent-guides/CLI-UI-PARITY.md`.
- The logic of a new feature (its rules, the order of its steps, what each outcome means) goes in `src/shared/maestro-lib/`, so a headless host can run it too. The app passes in what only a desktop has. Record the feature in `Plans/maestro-lib-feature-audit.md` in the same change. Details: "New Feature Logic Goes in `maestro-lib`" in `CLAUDE.md`.
- A new modal, panel, or dashboard needs the entry and exit paths described in `docs/agent-guides/UI-PATTERNS.md`. Read that guide before building the surface.
- Every local model call goes through `runLocalInference()`: use a Local Models service or a task, never an engine, an inference package, or a hardcoded local server. ESLint enforces it. Read `docs/agent-guides/LOCAL-MODELS.md`.
- Any UI/UX change requires rendered screenshots embedded in the PR description or comment; upload them with `node scripts/upload-pr-screenshot.mjs --pr <number> <images...>` (see `CLAUDE.md`).
- Do not edit `docs/releases.md` by hand; release tooling owns it.

## Branch and validation rules

- Fix on the lowest branch containing the fault. Changes flow `main` to `rc` to `acappella`; the maintainer handles merges. Do not separately port a fix to higher branches unless the maintainer directs it.
- Do not push to `main` or `rc`. Open a PR, and when `CI passed` is green, queue it yourself with `node scripts/merge-pr.mjs <number> <full head commit>`. The exceptions are in "Fix on the Lowest Branch" in `CLAUDE.md`.
- Create worktrees through `maestro-cli create-worktree`, so they remain visible in Maestro.
- Before pushing, run relevant formatting, lint, type checks, and tests. Both Ubuntu and Windows CI test jobs must pass before merging.
- Use tabs for code indentation where the file does. Do not use em dashes or en dashes in any text you write.

## Detailed reference

Read only the relevant part of `CLAUDE.md` for architecture, commands, debugging, error handling, SSH remote behavior, terminology, and area specific rules. Its documentation index points to focused guides. This entry point does not replace those instructions.
