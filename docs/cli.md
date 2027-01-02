---
title: CLI
description: Send messages to agents, list sessions, run playbooks, and manage Maestro settings from the command line.
icon: square-terminal
---

Maestro includes a CLI tool (`maestro-cli`) for sending messages to agents, browsing sessions, running playbooks, managing settings, and controlling resources from the command line, cron jobs, or CI/CD pipelines. It runs on the Electron runtime that ships inside Maestro, so it needs no separate Node.js.

## Installation

The CLI is bundled with Maestro as a JavaScript file, `maestro-cli.js`, in the app's resources folder. It must run under the app's own executable with `ELECTRON_RUN_AS_NODE=1` set, not under a system `node`: its SQLite module (used by Cue, `maestro-cli host`, and `cue activity`) is built for the app's Electron and does not load in a system Node.js, so there `host start` reports Cue as failed and `cue activity` cannot read `cue.db`.

The simplest way is to let the app write the wrapper: **Settings → General → Maestro CLI → Install / Update CLI**. It writes `~/.local/bin/maestro-cli` (`maestro-cli.cmd` on Windows) in exactly that form and adds `~/.local/bin` to your `PATH`. Run it again after moving or updating the app.

To write the wrapper by hand, use the line for your install:

```bash
# macOS (Maestro.app in /Applications)
printf '#!/bin/bash\nELECTRON_RUN_AS_NODE=1 "/Applications/Maestro.app/Contents/MacOS/Maestro" "/Applications/Maestro.app/Contents/Resources/maestro-cli.js" "$@"\n' | sudo tee /usr/local/bin/maestro-cli && sudo chmod +x /usr/local/bin/maestro-cli

# Linux (deb or rpm, installed to /opt/Maestro)
printf '#!/bin/bash\nELECTRON_RUN_AS_NODE=1 "/opt/Maestro/maestro" "/opt/Maestro/resources/maestro-cli.js" "$@"\n' | sudo tee /usr/local/bin/maestro-cli && sudo chmod +x /usr/local/bin/maestro-cli
```

**Linux AppImage.** A running AppImage lives in a temporary mount (`/tmp/.mount_*`) that gets a new name on every launch, so a hand-written wrapper cannot point into it. Use **Settings > Install / Update CLI**: it writes a shim that re-enters the AppImage in node mode, plus a bootstrap beside it that resolves the bundled CLI from the mount that run creates. The shim keeps working after a restart and while the desktop app is closed. After an AppImage update that renames the file, launch the new AppImage once so Maestro can repair the shim. Maestro also repairs an older shim that pointed at a `/tmp/.mount_*` path at the next launch.

For a mount-free wrapper, extract the AppImage once to a directory that stays, and point the wrapper there:

```bash
# Extracts to ./squashfs-root; repeat after each AppImage update
./maestro-<version>-x86_64.AppImage --appimage-extract
rm -rf "$HOME/maestro-app"               # replace the previous extraction
mv squashfs-root "$HOME/maestro-app"     # any directory you keep
printf '#!/bin/bash\nELECTRON_RUN_AS_NODE=1 "%s/maestro-app/maestro" "%s/maestro-app/resources/maestro-cli.js" "$@"\n' "$HOME" "$HOME" | sudo tee /usr/local/bin/maestro-cli && sudo chmod +x /usr/local/bin/maestro-cli
```

If a Settings-installed shim at `~/.local/bin/maestro-cli` takes precedence in `PATH`, remove it and its bootstrap with `rm -f "$HOME/.local/bin/maestro-cli" "$HOME/.local/bin/maestro-cli-bootstrap.js"`. Then check that `command -v maestro-cli` resolves to `/usr/local/bin/maestro-cli`.

**Windows.** The installer puts Maestro in `%LOCALAPPDATA%\Programs\Maestro` when installed for the current user (the default), or in `%ProgramFiles%\Maestro` when installed for all users; you may also have picked another folder. Set `$MaestroDir` to yours, then run in PowerShell (no Administrator needed):

```powershell
$MaestroDir = "$env:LOCALAPPDATA\Programs\Maestro"   # or "$env:ProgramFiles\Maestro"
New-Item -ItemType Directory -Force "$env:USERPROFILE\.local\bin" | Out-Null
@"
@echo off
set "ELECTRON_RUN_AS_NODE=1"
"$MaestroDir\Maestro.exe" "$MaestroDir\resources\maestro-cli.js" %*
"@ | Out-File -FilePath "$env:USERPROFILE\.local\bin\maestro-cli.cmd" -Encoding ASCII
```

Then add `%USERPROFILE%\.local\bin` to your user `PATH`. The portable build (`Maestro-Portable-*.exe`) unpacks itself to a temporary folder on each launch and deletes it on exit, so it cannot back a wrapper; use the installer build for the CLI.

To run a single command without a wrapper, use the same form directly:

```bash
ELECTRON_RUN_AS_NODE=1 "/Applications/Maestro.app/Contents/MacOS/Maestro" "/Applications/Maestro.app/Contents/Resources/maestro-cli.js" list groups
```

## Usage

### Global Flags and Exit Codes

Two flags work on every command:

| Flag          | Description                                                                    |
| ------------- | ------------------------------------------------------------------------------ |
| `-q, --quiet` | Suppress incidental success output (errors still print). Never gates `--json`. |
| `--verbose`   | Print extra detail where available                                             |

Commands exit with a standardized code so scripts and CI can branch on the failure class:

| Code  | Meaning                                                                                               |
| ----- | ----------------------------------------------------------------------------------------------------- |
| `0`   | Success                                                                                               |
| `1`   | Generic / uncategorized failure                                                                       |
| `2`   | Invalid usage (unknown flag, bad argument, nothing to do)                                             |
| `3`   | The Maestro desktop app is not running or not reachable                                               |
| `4`   | The running app does not support the command (older build)                                            |
| `5`   | The app was reachable but did not respond in time                                                     |
| `6`   | Blocked by a Maestro Cue safety rule (see [Cue Safety and Limits](./maestro-cue-safety#from-the-cli)) |
| `7`   | The request ran and has no answer (the model could not)                                               |
| `8`   | The app declined by a switch or a budget (do not retry)                                               |
| `130` | The operator interrupted the run (Ctrl+C)                                                             |

Every verb reports a failure the same way. A person reads one `Error:` line on stderr. Under `--json`, a script reads one object on stdout, `{ "success": false, "error": "..." }`, and the exit code names the class. A bridge call that fails exits `3`, `4` or `5` instead of `1`; only `send` and `goal-run` keep exit codes of their own.

Every verb that returns data takes `--json` (`completions`, `reference`, which has `--format`, and `mcp serve` are the exceptions), including the ones that always print JSON (`send`, `dispatch`, `queue`, `gist create`, `settings media-status`), where the flag changes nothing. Every verb also ends its `--help` with an `Examples:` block, and `maestro-cli reference` prints the same examples under each command (`--format json` carries them as `examples`). A test walks the live command tree and fails on a verb that has no description or no example, so a new verb cannot skip either.

Almost every verb that needs the desktop app reports its absence the same way: the message `Maestro desktop app is not running or not reachable`, exit code `3`, and with `--json` (or on verbs that always print JSON) the code `MAESTRO_NOT_RUNNING`:

```json
{
	"success": false,
	"error": "Maestro desktop app is not running or not reachable",
	"code": "MAESTRO_NOT_RUNNING"
}
```

This covers a missing or stale discovery file, a connection that never opens, and one refused at the network level. An app that answers but refuses the connection (for example the Web Login gate) is running, so it reports its own error instead.

A few verbs do not follow this yet: `steer-auto-run`, `quick-chat`, `window`, `maestro-run` and `plugin list|update` print the same message but exit `1` with no `code`, and the `computer-history` writes exit `1` with the message wrapped in `Could not reach the Maestro app (...)`. In a script, treat exit `1` from these as possibly meaning the app is not running.

When `MAESTRO_CALLER_RUN_PROOF_FILE` is set while a CLI secret is present in discovery, no `MAESTRO_CLI_HOST` override is set, and no explicit endpoint is passed, a missing or invalid proof file fails with `CallerRunUnavailable` if anything is listening on the discovered port. The same applies when the host rejects the proof with WebSocket close code `1008` (`CallerRunUnavailable`). When nothing is listening on the discovered port, the app is not running, and the verb reports `MAESTRO_NOT_RUNNING` (`send` runs the agent itself). Every verb that reports `MAESTRO_NOT_RUNNING` (excluding the exceptions listed above) reports this failure by exiting `1`, emitting JSON code `CALLER_RUN_UNAVAILABLE`, and writing an actionable hint to stderr naming `MAESTRO_CALLER_RUN_PROOF_FILE` (never the proof path, file contents, or OS error).

### Who Moves the View (`--background` / `--focus`)

Focus belongs to whoever is at the keyboard. An agent may create a surface; it should not decide you ought to be looking at it. Every verb that can move the Maestro view or raise a notice therefore accepts `--background`, which means exactly two things: the active agent does not change, and the active tab inside any agent does not change. The surface is still created and still addressable - it lands in the tab bar the way a browser opens a background tab.

Maestro's own system prompt tells agents to **pass `--background` by default** and to drop it only when you asked to be shown something. What follows describes what each verb does when the flag is absent, which is unchanged.

`--focus` is the opposite ask, and it ships on every one of these verbs even where it only names the current default. If both are passed, `--focus` wins.

**The flag is additive: one verb's default changed.** An unflagged call behaves exactly as it always has, except `refresh-auto-run`, which is now background by default because its old focusing default only ever pulled you away from the agent you were looking at.

| Command                     | Default when neither flag is passed                    |
| --------------------------- | ------------------------------------------------------ |
| `open-file`                 | switches to the file                                   |
| `open-terminal`             | switches to the new terminal                           |
| `open-browser`              | switches to the new browser tab                        |
| `tab new`                   | switches to the new tab                                |
| `tab reopen`                | switches to the restored tab                           |
| `tab compact`               | switches to the compacted tab                          |
| `tab merge`                 | switches to the receiving tab, which sends the context |
| `tab transfer`              | switches to the new tab in the target agent            |
| `dispatch --new-tab`        | **background** (as it always was)                      |
| `dispatch` (no `--new-tab`) | selects the target agent                               |
| `create-agent`              | selects the new agent                                  |
| `duplicate-agent`           | selects the new agent                                  |
| `create-worktree`           | selects the new agent                                  |
| `switch-mode`               | switches the mode                                      |
| `refresh-auto-run`          | **background** (`--focus` to switch)                   |
| `auto-run`                  | moves no view; shows worktree setup notices            |
| `refresh-files`             | **already quiet**; flag accepted, no effect            |

`focus-agent`, `send --tab`, `open`, and `open-graph` exist _to_ move the view - you named that intent - so they take no placement flag. The graph in particular is a full-window overlay whose only effect is being looked at, so a background one would do nothing at all.

`switch-mode` is the one verb here that creates nothing: changing an agent's rendered surface is its entire effect, so there is no background surface to leave behind. `--background` there means "skip it rather than move me", and it only refuses when the target is the agent already on screen. Switching an off-screen agent changes no pixels and goes through normally.

`dispatch` is two verbs wearing one name. With `--new-tab` it creates a tab you will address by the id it prints, so it is background by default. Without it, it writes into an existing conversation and selects that agent, as it always has. `create-worktree --message` uses the same write path, and carries whatever placement you asked `create-worktree` for - so `--background` no longer creates the agent quietly and then yanks you onto it one message later.

`refresh-files` accepts `--background` and ignores it, because it never moved the view or said anything in the first place: the Files panel it refreshes is only drawn for the agent already on screen. That is deliberate rather than an oversight. The advice given to agents is "pass `--background` unless the user asked to be taken there", and an unknown option is a hard error - so one verb that refused the flag would turn a good habit into a failed command.

Errors ignore placement. A command that fails still raises its toast with `--background` set: the flag decides where a surface goes, not whether you get to hear that something broke.

### Sending Messages to Agents

Send a message to an agent and receive a structured JSON response. Supports creating new sessions or resuming existing ones for multi-turn conversations.

```bash
# Send a message to an agent (creates a new session)
maestro-cli send <agent-id> "describe the authentication flow"

# Resume an existing session for follow-up
maestro-cli send <agent-id> "now add rate limiting" -s <session-id>

# Send in read-only mode (agent can read but not modify files)
maestro-cli send <agent-id> "analyze the code structure" -r
```

The response is always JSON:

```json
{
	"agentId": "a1b2c3d4-...",
	"agentName": "My Agent",
	"sessionId": "abc123def456",
	"response": "The authentication flow works by...",
	"success": true,
	"outcome": "completed",
	"usage": {
		"inputTokens": 1000,
		"outputTokens": 500,
		"cacheReadInputTokens": 200,
		"cacheCreationInputTokens": 100,
		"totalCostUsd": 0.05,
		"contextWindow": 200000,
		"contextUsagePercent": 1
	}
}
```

`outcome` says how the turn ended:

| `outcome`                | `success` | Meaning                                                                                                 |
| ------------------------ | --------- | ------------------------------------------------------------------------------------------------------- |
| `completed`              | `true`    | Clean exit with the provider's explicit done signal.                                                    |
| `completed-with-warning` | `true`    | An answer was captured, but the process exited non-zero or never sent a done signal.                    |
| `interrupted`            | `false`   | The send was stopped (Ctrl+C or SIGTERM). Never reported as a crash, even if the agent wrote to stderr. |
| `crashed`                | `false`   | No usable answer, a classified provider error (auth, rate limit, ...), or the process failed to start.  |

For providers that stream JSON lines (everything except Claude Code), a captured answer outranks a bare non-zero exit, but not a specific provider error: a turn whose stderr says the login expired fails even if some text was produced. Claude Code keeps requiring a clean exit. A process killed by a signal nobody requested is always `crashed`.

The first Ctrl+C stops the agent gracefully (SIGTERM, then SIGKILL after 5 seconds if it ignores it) and exits with code `130`; a second Ctrl+C exits immediately. Other failures exit with `1`. Over an SSH remote this stops the local `ssh` client, and the remote process is not guaranteed to receive the hangup.

On failure, `success` is `false` and an `error` field is included:

```json
{
	"success": false,
	"error": "Agent not found: bad-id",
	"code": "AGENT_NOT_FOUND"
}
```

| Flag                 | Description                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `-s, --session <id>` | Resume a provider session (the `sessionId` a previous `send` returned, or one from `list sessions`) instead of creating a new one |
| `-r, --read-only`    | Run in read-only/plan mode (agent cannot modify files)                                                                            |
| `-t, --tab`          | Open/focus the agent's session tab in the Maestro desktop app                                                                     |
| `--no-history`       | Do not write a History entry for this turn                                                                                        |
| `--no-synopsis`      | Skip the synopsis turn; the History entry carries the response text                                                               |

`send` runs headless, beside the desktop: it never writes into a desktop tab. `--session` takes a **provider** session id, not a Maestro tab id. A tab id is refused with `SESSION_IS_TAB_ID`, and the provider session of a tab that is mid-turn is refused with `TAB_BUSY` (resuming it would put a second writer on one conversation). Both errors name the command that does what you meant: to deliver a message into a live tab, waiting behind a busy turn, use `maestro-cli dispatch <agent-id> "<message>" --tab <tab-id> --queue`.

Every `send` writes an entry to the agent's History, the same file the desktop History panel reads, whether or not the desktop app is running (an open app picks it up live). Who started the send decides the kind of entry. A send Maestro Cue started (a `command` action that runs `maestro-cli send`, or an agent Cue woke that runs it) is a `CUE` entry, and the turn it runs is marked `MAESTRO_QUERY_SOURCE=cue`. A send run from another agent's shell is an `AGENT` entry whose summary opens with `Sent by <agent>:`. Both carry a pass/fail indicator. A send from your own shell or a script is a `USER` entry. A successful turn is summarized by a short synopsis turn resumed on the same provider session at the cheapest model and effort, unless that would shrink the context window, in which case the agent's own model is kept. If the synopsis reports nothing to record, fails, or prints a provider error, the first line of the response is used instead. After a `--read-only` send the synopsis turn is read-only too. Failed and interrupted turns are recorded without a synopsis turn. A History write that fails prints a warning on stderr and never fails the send; the JSON on stdout is unchanged either way. Use `--no-synopsis` to skip the extra turn, or `--no-history` to record nothing.

For desktop-handoff workflows (route the message through a desktop tab, return an addressable tab id, etc.) use [`maestro-cli dispatch`](#dispatching-to-a-desktop-tab) instead.

Error codes: `AGENT_NOT_FOUND`, `AGENT_UNSUPPORTED`, `<AGENT>_NOT_FOUND` (e.g. `CLAUDE_CODE_NOT_FOUND`, `CODEX_NOT_FOUND`), `SESSION_IS_TAB_ID`, `TAB_BUSY`, `MAESTRO_NOT_RUNNING`, `CALLER_RUN_UNAVAILABLE`, `COMMAND_FAILED`. `CALLER_RUN_UNAVAILABLE` fires instead of falling back to a local run when `MAESTRO_CALLER_RUN_PROOF_FILE` is missing, malformed, or rejected by the host with close code `1008` (see [Global Flags and Exit Codes](#global-flags-and-exit-codes)).

Supported agent types: any installed provider - `claude-code`, `codex`, `opencode`, `factory-droid`, `copilot-cli`, `hermes`, `pi`, `qwen3-coder`, `omp`.

#### Messages that start with a dash

Messages whose first character is a Unicode dash (U+2014 em dash or U+2013 en dash), a double hyphen (`--`), or an ASCII hyphen/minus (`-`) collide with option parsing and will be rejected as unknown flags. Use the standard `--` end-of-options separator so the message is passed verbatim:

```bash
maestro-cli send <agent-id> -- "- revise the spec"
maestro-cli send <agent-id> -s <session-id> -- "--re-run"
maestro-cli dispatch <agent-id> -- "--force the rewrite"
```

Everything after `--` is treated as positional, so any flags you need must come before the separator. For `send` that's `-s`, `-r`, `-t` (`-t` is the boolean focus flag here); for `dispatch` it's `-t`/`--tab`, `--new-tab`, `-f`.

### Dispatching to a Desktop Tab

`dispatch` hands a prompt to an agent in the running Maestro desktop app and returns the tab/session id, so callers can address the same tab on follow-up calls without holding a persistent channel. Use this for orchestration use cases (Cue pipelines, external bots, multi-step automations).

```bash
# Dispatch to the active tab of an agent
maestro-cli dispatch <agent-id> "review the PR description"

# Open a fresh tab and dispatch the prompt into it (hidden: no chip in the strip)
maestro-cli dispatch <agent-id> "start a new review pass" --new-tab

# Same, but give the new tab a chip so it shows in the tab strip
maestro-cli dispatch <agent-id> "start a new review pass" --new-tab --visible

# Continue a previous dispatch by targeting its tab
maestro-cli dispatch <agent-id> "and now run the tests" -t <tab-id>

# Force a write into a tab that is itself mid-turn (requires allowConcurrentSend=true).
# An idle tab of a busy agent needs no --force: it runs its own turn in parallel.
maestro-cli dispatch <agent-id> "interrupt with this" -f

# Pick how an @mention runs instead of leaving it to the wording
maestro-cli dispatch <agent-id> "fix the flaky test, then tell @Reviewer" --routing handoff
```

Output is always JSON. `sessionId` and `tabId` are the same value, duplicated so polling consumers can use either name:

```json
{
	"success": true,
	"agentId": "a1b2c3d4-...",
	"sessionId": "tab-xyz",
	"tabId": "tab-xyz"
}
```

| Flag                             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--new-tab`                      | Create a fresh AI tab in the target agent and deliver the prompt into it. The tab is hidden: it is named from the prompt and runs normally, but draws no chip in the tab strip until you open it from the completion toast or the caller's delegation pill. It runs now, even while another tab of the agent is mid-turn. Mutually exclusive with `-t` and `-f` (a new tab is never mid-turn, so there is nothing to force)                                                                                                                |
| `--visible`                      | With `--new-tab`: give the new tab a chip in the tab strip instead of creating it hidden. `--focus` implies it                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `--background`                   | Leave the view where it is. Already the default with `--new-tab`; without it, suppresses the agent switch                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `--focus`                        | Move the view to the target after dispatching                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `-t, --tab <id>`                 | Target an existing tab by id (from a previous `dispatch`). Mutually exclusive with `--new-tab`                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `-f, --force`                    | Write into a tab that is itself mid-turn (two answers interleave in one conversation). Gated by `allowConcurrentSend`; errors with code `FORCE_NOT_ALLOWED`. An idle tab of a busy agent needs no `--force`. Cannot be combined with `--new-tab`                                                                                                                                                                                                                                                                                           |
| `--if-last-message <message-id>` | Deliver only if this is still the tab's last message and no turn is running. Requires `-t`. Cannot be combined with `--new-tab`, `--queue`, `--held`, `-f` or `--shell`                                                                                                                                                                                                                                                                                                                                                                    |
| `--unless-auto-drive`            | Send only if Auto Drive is off for the agent. Otherwise nothing is sent and the code is `AUTO_DRIVE_ON`. For an answer to a finished turn, which Auto Drive would answer too. Cannot be combined with `--queue`, `--held` or `--shell`.                                                                                                                                                                                                                                                                                                    |
| `--routing <mode>`               | How the message's `@mentions` run, the same pick as the composer's routing strip: `parallel` (both answer; this agent waits for the reply), `consult-first` (the mentioned agent answers first), `handoff` (this agent's answer is sent on), or `only` (just the mentioned agents answer). Overrides what the wording implies. Works with `--queue` and `--new-tab`. Errors with `INVALID_OPTIONS` for an unknown mode or a message that mentions no other agent. Read it back with `queue list`, which shows each item's `mentionRouting` |

#### How the new tab is named

When an agent runs `dispatch --new-tab` from its own shell, the new tab is named after that agent and the subject of the prompt, for example `↩ Research Checkout Bug Fix`. If [automatic tab naming](./general-usage#automatic-tab-naming) is on, a generated title replaces the subject and the `↩ <Agent>` part stays. A dispatch from your own terminal, or from an agent to itself, opens a tab that is named like any other. A dispatch into an existing tab never renames it. To choose the name yourself, run `maestro-cli tab rename` with the returned tab id.

#### Answer one specific message

A tool that reads a tab, asks someone, and sends the answer back must not land that answer on a newer question. Name the message you are answering:

```bash
LAST=$(maestro-cli session show <tab-id> --tail 1 --json | jq -r '.messages[-1].id')
maestro-cli dispatch <agent-id> "Yes, use the first one" --tab <tab-id> --if-last-message "$LAST"
```

If the tab has a newer message, or a turn is running in it, nothing is sent and the command exits 1 with code `LAST_MESSAGE_CHANGED`. The app makes this check in the same step that writes the prompt into the tab, so there is no gap to poll across. Two sends that answer the same message cannot both land. A hosted agent runs on another machine that cannot make this check, so a guarded send to one is refused with `UNSUPPORTED`.

Error codes: `INVALID_OPTIONS`, `AGENT_NOT_FOUND`, `FORCE_NOT_ALLOWED`, `MAESTRO_NOT_RUNNING`, `CALLER_RUN_UNAVAILABLE`, `SESSION_NOT_FOUND`, `DISPATCH_REFUSED`, `LAST_MESSAGE_CHANGED`, `AUTO_DRIVE_ON`, `UNSUPPORTED` (the running app is older than `--if-last-message`, or the agent is hosted), `NEW_TAB_NO_ID`, `COMMAND_FAILED`. `DISPATCH_REFUSED` fires when the desktop declines the prompt, most often because the target tab is mid-turn (use `--queue` to wait for it). `NEW_TAB_NO_ID` fires when the desktop app acknowledges `--new-tab` without returning a tab id, leaving callers nothing to chain follow-up dispatches against. Requires the Maestro desktop app to be running.

### Run a Shell Command in an AI Chat (`dispatch --shell`)

`dispatch --shell` runs the message as a shell command in the chat instead of sending it to the agent. It is [command mode](./general-usage#command-mode-) (the composer's `!`) from the command line: the same live card in the transcript, the same working directory (on the agent's SSH remote or Maestro host, if it has one), and the same up-arrow history. The agent never sees the command or its output.

```bash
# Run in the agent's active AI tab, or in a named one
maestro-cli dispatch <agent-id> --shell "git status"
maestro-cli dispatch <agent-id> --shell --tab <tab-id> "npm test"

# Read the output back. With no run id: the newest command in the tab.
maestro-cli shell read <agent-id>

# Wait for it to finish, and get the exit code
maestro-cli shell read <agent-id> <run-id> --wait --timeout 300 --json

# Press the card's Stop button
maestro-cli shell stop <agent-id> <run-id>
```

`dispatch --shell` returns as soon as the card exists, so it does not wait for the command. The reply adds two fields to the usual ones: `runId`, which names the run for `shell read` and `shell stop`, and `cwd`, where it runs.

A failure carries `runId` too, except when the options or the agent were wrong. If the answer was lost on the way (a timeout, a dropped connection), the command may have started. Retry with that id, and a command that did start is answered instead of run a second time:

```bash
maestro-cli dispatch <agent-id> --shell --run-id <run-id> "npm test"
```

- **It runs now**, even while the agent is mid-turn. There is no turn to queue behind or be called back about, so `--new-tab`, `--force`, `--queue`, and the `--notify-on-complete` family are refused with `INVALID_OPTIONS`.
- **Your view and scroll position stay put** unless you pass `--focus`.
- **Typing `!` in the message does not do this.** `dispatch <agent-id> "!ls"` sends the text `!ls` to the agent.
- **There is no keyboard.** A command that prompts (a password, `[y/N]`, an editor) hangs until stopped. Use a [terminal tab](#run-a-command-in-an-existing-terminal-tab) for those.

`shell read` prints the output alone on stdout, with escape codes removed, and the status on stderr. `--json` returns a `run` object: `status`, `exitCode`, `durationMs`, `output`, `totalLines`, and `truncated` when the card hit its output cap. It reads commands you typed in the app too.

| `status`      | Meaning                                                   |
| ------------- | --------------------------------------------------------- |
| `running`     | Still going; `output` is what it has printed so far       |
| `finished`    | Exited on its own; see `exitCode`                         |
| `cancelled`   | Stopped with `shell stop` or the card's Stop button       |
| `interrupted` | Maestro quit while it was running, so it has no exit code |

With `--wait`, `shell read` exits 1 if the command is still running at the timeout (default 120 seconds). It prints the output so far, and the command keeps running.

### Dispatch with Callback (`--notify-on-complete`)

`dispatch` is fire-and-forget: it returns a tab id and exits, and nothing tells the caller when that delegated run finished. `--notify-on-complete` closes that loop. When the dispatch finishes, Maestro starts a **real turn in the calling agent's live tab** carrying the result plus a handle to the full output, so an orchestrator can run build -> review -> fix -> verify without a human relaying "it's done, carry on".

```bash
# Delegate a review, and wake me when it is done
maestro-cli dispatch <reviewer-agent> "review the diff on feat/x" \
	--new-tab \
	--notify-on-complete <orchestrator-agent>
```

The response echoes the armed callback:

```json
{
	"success": true,
	"agentId": "reviewer-...",
	"sessionId": "tab-xyz",
	"tabId": "tab-xyz",
	"callbackId": "cb_01j...",
	"notifyOnComplete": "orchestrator-...",
	"note": "The result arrives as a new turn, queued until your current turn ends. ..."
}
```

| Flag                              | Description                                                                                                                 |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `--notify-on-complete <agent-id>` | Agent to wake when this dispatch finishes. Requires `--new-tab` or `--tab`                                                  |
| `--callback-tab <id>`             | Specific caller tab to wake. Default: the tab that ran `dispatch`, else a new tab                                           |
| `--callback-prompt <text>`        | Replace the default wake-up prompt body. `{{DISPATCH_*}}` variables below are substituted                                   |
| `--callback-timeout <seconds>`    | Stop waiting and fire a `timeout` callback after this long. Default 3600, hard cap 86400. The dispatched turn keeps running |

**Semantics**

- **Correlated.** The callback is bound to the `(target agent, target tab)` pair established at dispatch time, and only arms once the dispatched process actually starts. Other tabs of the same agent, a predecessor turn a `--queue`d dispatch is waiting behind, and other messages queued on the same tab never trigger it. This is why an explicit `--new-tab` or `--tab` is required. One exception: a hosted agent's turns do not say which queued message they run, so there the next turn of that tab triggers the callback, even when it runs another queued message. Use `--new-tab` for a hosted agent when that matters.
- **Fires exactly once**, on final completion. A second exit is a no-op.
- **Auto Run aware.** If the dispatched prompt starts an Auto Run, the callback waits for the whole batch, not for task 1. A 6-task run wakes the caller once.
- **Retry aware.** If the provider refuses the turn for quota or availability and Agent Resilience holds it for a resend, the callback waits for the resend and reports how that went. It reports `failed` only if the retry is stopped or given up, and the callback timeout still applies while it waits.
- **Carries a handle, not just a slice.** The inlined result is capped at 5000 characters (same as Cue's `{{CUE_SOURCE_OUTPUT}}`); `{{DISPATCH_TARGET_ID}}` and `{{DISPATCH_TAB_ID}}` let the caller read the untruncated transcript with `maestro-cli session show <tabId>`.
- **Busy-safe delivery.** The wake-up turn goes through the same execution queue `dispatch --queue` uses, so a busy caller gets it on its next idle turn instead of having it dropped or interleaved.
- **Lands where it was asked for.** The wake-up goes to the tab that ran `dispatch` (or `--callback-tab`). When there is no such tab, because the dispatch came from a Cue or bot run, from your own shell, or the tab was closed meanwhile, it opens a new hidden tab in the caller agent: no chip in the tab strip, no unread mark, no completion toast. The turn is still saved to History and listed in the Notification Center, and opening it from either reveals the tab. An agent error in that tab still raises the agent error dialog. It never lands in whatever tab happens to be active.
- **Self-cleaning.** Entries live in a main-process registry, never in `cue.yaml`. They expire on timeout and are dropped when the dispatch is rejected. A `--queue`d dispatch starts its timeout when its own turn starts, so time spent waiting in line does not count. They do not survive a desktop restart.
- **Non-blocking, and it needs the turn to end.** The callback is a new turn in the caller's tab, queued until the dispatching turn ends; no provider takes it mid-turn. A turn that waits for the result (a `sleep` loop, a poll) waits for its own queued callback and never ends. After a dispatch, finish the work that does not depend on the result and end the turn. The response's `note` field says the same, for the agent that reads it.
- **Shown as a result card.** In the caller's transcript the wake-up is a collapsed card, not the raw prompt: the agent it came from, the exit code, the duration, and Auto Run task counts. Click it to read a short preview of the result, with a link to the source tab for the full transcript. The agent still receives the full prompt. A custom `--callback-prompt` shows as plain text.

**Callback prompt variables** (usable in `--callback-prompt`):

`{{DISPATCH_CALLBACK_ID}}`, `{{DISPATCH_TARGET_ID}}`, `{{DISPATCH_TARGET_NAME}}`, `{{DISPATCH_TAB_ID}}`, `{{DISPATCH_STATUS}}` (`completed` | `failed` | `timeout` | `cancelled`), `{{DISPATCH_EXIT_CODE}}`, `{{DISPATCH_DURATION}}`, `{{DISPATCH_OUTPUT}}`, `{{DISPATCH_OUTPUT_TRUNCATED}}`, `{{DISPATCH_TASKS_COMPLETED}}`, `{{DISPATCH_TASKS_TOTAL}}`, `{{DISPATCH_PROMPT}}`, `{{DISPATCH_FAILURE_REASON}}` (one line saying why the dispatch failed, such as the agent's own error, a stop in Maestro, or a signal sent from outside Maestro; empty unless the status is `failed`), `{{DISPATCH_STATUS_NOTE}}` (ends in a newline; on `failed`, the reason and how to continue in the same tab; on `timeout`, that the dispatched turn was not stopped and may still be running; empty otherwise).

> [!NOTE]
> `{{DISPATCH_OUTPUT}}` is another agent's output landing in your agent's prompt - the same trust model as Cue's `{{CUE_SOURCE_OUTPUT}}` and cross-agent consults. The default wrapper fences it and labels it as untrusted data. Keep that fencing if you supply your own `--callback-prompt`.

Additional error cases: a callback agent that cannot be resolved (`AGENT_NOT_FOUND`), a callback that targets the dispatch tab itself, a tab that already has an armed callback (`CALLBACK_ALREADY_ARMED`), and callback flags passed without `--notify-on-complete` (all `INVALID_OPTIONS`).

### Dispatching from Inside an Auto Run

An Auto Run task (either mode) runs with `MAESTRO_CALLER_AUTORUN_ID` set, and `dispatch` reads it. There is no flag to pass:

- A dispatch that names no destination (no `--tab`, `--new-tab`, `--queue`, `--force`, or `--notify-on-complete`) goes to a **new hidden tab**, as if `--new-tab` were passed.
- A dispatch with `--new-tab` or `--tab` is **tracked by the run**: the run waits for it before its next task or iteration, and feeds the result into that turn's prompt. See [Delegating to Other Agents](autorun-playbooks.md#delegating-to-other-agents).
- `--callback-timeout <seconds>` bounds that wait (default 3600, hard cap 86400). `--callback-tab` and `--callback-prompt` still require `--notify-on-complete`.
- `--notify-on-complete <this agent>` with no `--callback-tab` also reports to the run: the task has no tab to wake, so it means the same as a plain dispatch. `--callback-prompt` with it is refused (`INVALID_OPTIONS`). When the run cannot track it (the run has ended, or the tab already carries a callback), the plain callback is kept and the result goes to a new hidden tab of this agent, with `autoRunTracked: false`.
- `--notify-on-complete` naming another agent, or with an explicit `--callback-tab`, takes over: that callback wakes its own destination instead of reporting to the run.

The reply says whether the run tracks the dispatch:

```json
{
	"success": true,
	"agentId": "worker-...",
	"tabId": "tab-xyz",
	"callbackId": "cb_01j...",
	"autoRunTracked": true
}
```

`"autoRunTracked": false` means the work was handed over but the run will not wait for it: it had no tab to correlate (`--queue` to the active tab), the tab already carried a callback, or the run had already ended. A note on stderr says the same. `auto-run-status -a <agent>` lists the delegations a run is waiting on.

### Listing Sessions

Browse an agent's session history, sorted most recent to oldest. Supports pagination with limit/skip and keyword search.

```bash
# List the 25 most recent sessions
maestro-cli list sessions <agent-id>

# Limit to 10 results
maestro-cli list sessions <agent-id> -l 10

# Paginate: skip the first 25, show next 25
maestro-cli list sessions <agent-id> -k 25

# Page 3 of 10-item pages
maestro-cli list sessions <agent-id> -l 10 -k 20

# Search for sessions by keyword (matches session name and first message)
maestro-cli list sessions <agent-id> -s "authentication"

# Combine limit, skip, and search with JSON output
maestro-cli list sessions <agent-id> -l 50 -k 0 -s "refactor" --json
```

| Flag                     | Description                                        | Default |
| ------------------------ | -------------------------------------------------- | ------- |
| `-l, --limit <count>`    | Maximum number of sessions to return               | 25      |
| `-k, --skip <count>`     | Number of sessions to skip (for pagination)        | 0       |
| `-s, --search <keyword>` | Filter by keyword in session name or first message | -       |
| `--json`                 | Output as JSON                                     | -       |

For a [hosted agent](./federation) the sessions are the open tabs on its host. When the host does not answer, the ones this computer has are listed with a warning. JSON then has `hostedOn` (the peer), `source` (`host` or `local`), and `hostError`.

JSON output includes full session metadata:

```json
{
	"success": true,
	"agentId": "a1b2c3d4-...",
	"agentName": "My Agent",
	"totalCount": 42,
	"filteredCount": 3,
	"sessions": [
		{
			"sessionId": "abc123",
			"sessionName": "Auth refactor",
			"modifiedAt": "2026-02-08T10:00:00.000Z",
			"firstMessage": "Help me refactor the auth module...",
			"messageCount": 12,
			"costUsd": 0.05,
			"inputTokens": 5000,
			"outputTokens": 2000,
			"durationSeconds": 300,
			"starred": true
		}
	]
}
```

Currently supported for `claude-code` agents.

### Session Inspection

Inspect open AI tabs across the running Maestro desktop app and read their conversation history. Pair `dispatch --new-tab` (writes, returns a `tabId`) with `session show <tabId>` (reads, supports `--since` and `--tail`) to build a stateless poll loop without owning a persistent connection - used by Maestro-Discord and Cue follow-ups.

Both verbs talk to the running desktop over the same WebSocket as `dispatch`. There is no on-disk fallback: if the app is not running, the CLI reports `MAESTRO_NOT_RUNNING` and exits `3`.

#### List Open Tabs

Flatten the open tabs across every Maestro agent into addressable entries. By default the list holds the AI tabs the tab strips draw, so its count matches the screen:

```bash
# Default: compact text (one tab per line)
maestro-cli session list

# JSON for scripting
maestro-cli session list --json

# Hidden tabs only, visible plus hidden, or every tab with its visibility
maestro-cli session list --hidden
maestro-cli session list --include-hidden --json
maestro-cli session list --all

# File, browser, and terminal tabs too (or one kind: file, browser, terminal)
maestro-cli session list --type all
```

Every entry carries a `visibility`:

| `visibility` | Meaning                                                                                                    |
| ------------ | ---------------------------------------------------------------------------------------------------------- |
| `visible`    | The tab strip draws a chip for it, standalone or inside a tiled group                                      |
| `hidden`     | A real tab the tab bar does not show, such as the transcript a `maestro-cli ask` consult leaves behind     |
| `orphaned`   | The tab has no slot in the strip at all: a close that did not fully apply. Maestro clears these at startup |

The default lists `visible` tabs only; `--hidden` lists the hidden ones, `--include-hidden` lists both, and `--all` adds orphans. `session list --type all` with no scope flag counts the same tabs as the Usage Dashboard **Open Tabs** card. AI entries also carry `hidden` and `inTabOrder` (whether the agent's tab order holds a ref for the tab; a tab tiled into a group has none but is still on screen).

Default text columns: `state` (`busy` / `idle`), star (`★` if starred), `tabId`, agent name + id, tab name, `createdAt` (relative), and `[hidden]` or `[orphaned: ...]` on a tab that is not visible. A file, browser, or terminal row shows its kind, `*` if it is the agent's selected tab of that kind, `tabId`, agent, name, and the file path, URL, or shell directory. One tab per line so the output pipes cleanly into `grep`, `awk`, etc. A last line counts the tabs the chosen scope left out.

JSON envelope. `scope` is `visible`, `hidden`, `visible+hidden`, or `all`; `type` is the `--type` value; `counts` holds every tab of the chosen type by visibility, whatever the scope listed; `visibilityReported` is `false` when the running Maestro is too old to tell hidden tabs apart. AI tabs are always in `sessions`. With a `--type` other than `ai`, the file, browser, and terminal tabs are in `tabs`:

```json
{
	"success": true,
	"scope": "visible",
	"type": "all",
	"counts": { "visible": 567, "hidden": 528, "orphaned": 0 },
	"visibilityReported": true,
	"sessions": [
		{
			"tabId": "tab-1",
			"sessionId": "tab-1",
			"agentId": "a1b2c3d4-...",
			"agentName": "Backend",
			"toolType": "claude-code",
			"name": "Refactor parser",
			"agentSessionId": "claude-uuid-1",
			"state": "idle",
			"createdAt": 1714268000000,
			"starred": false,
			"hidden": false,
			"inTabOrder": true,
			"visibility": "visible"
		}
	],
	"tabs": [
		{
			"tabId": "f1e2d3c4-...",
			"tabType": "file",
			"agentId": "a1b2c3d4-...",
			"agentName": "Backend",
			"name": "README.md",
			"target": "/repo/README.md",
			"active": false,
			"visibility": "visible"
		}
	]
}
```

To extract just `tabId`s with `jq`: `maestro-cli session list --json | jq '.sessions[].tabId'`.

#### Show Conversation History

Print a tab's live conversation log, including the user message of a turn that is still running, with optional cursor (`--since`) and cap (`--tail`) filters applied desktop-side so the wire payload stays small even on long conversations. A message you sent names the computer it was sent from, when that is known (`sentFrom` in the JSON output).

```bash
# Default: formatted transcript (header + per-message blocks)
maestro-cli session show <tab-id>

# JSON for scripting
maestro-cli session show <tab-id> --json

# Only messages newer than an ISO-8601 timestamp
maestro-cli session show <tab-id> --since "2026-04-28T10:00:00Z"

# `--since` also accepts a bare epoch number (auto-detects ms vs sec by magnitude,
# so both `Date.now()` and `Date.now() / 1000` cursors work without a unit flag)
maestro-cli session show <tab-id> --since 1714268000

# Cap at the last N messages (applied after `--since`)
maestro-cli session show <tab-id> --tail 20

# Combine cursor + cap for poll loops
maestro-cli session show <tab-id> --since "$LAST_TS" --tail 50
```

| Flag                  | Description                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `--since <timestamp>` | Only return messages strictly after this timestamp (ISO-8601, or epoch ms/sec auto-scaled) |
| `--tail <n>`          | Cap output to the last N messages (non-negative integer; applied after `--since`)          |
| `--json`              | Output as JSON (default is a formatted transcript)                                         |

JSON shape:

```json
{
	"success": true,
	"tabId": "tab-1",
	"sessionId": "tab-1",
	"agentId": "a1b2c3d4-...",
	"agentSessionId": "claude-uuid-1",
	"messages": [
		{
			"id": "log-1",
			"role": "user",
			"source": "user",
			"content": "Hello",
			"timestamp": "2026-04-28T10:00:00.000Z"
		},
		{
			"id": "log-2",
			"role": "assistant",
			"source": "ai",
			"content": "Hi there",
			"timestamp": "2026-04-28T10:00:01.000Z"
		}
	]
}
```

`role` is a coarse classification (`user` | `assistant` | `system` | `tool` | `thinking` | `error` | `unknown`) so conversational consumers can branch on intent; the raw `source` is preserved alongside for callers that need to discriminate further. ISO timestamps are emitted verbatim so a `messages[-1].timestamp` from one call can be fed directly back into `--since` on the next.

Error codes: `MISSING_TAB_ID`, `TAB_NOT_FOUND`, `INVALID_OPTION`, `MAESTRO_NOT_RUNNING`, `CALLER_RUN_UNAVAILABLE`, `COMMAND_FAILED`. All errors are emitted as `{ "success": false, "error": "...", "code": "..." }` with exit code `1`, except `MAESTRO_NOT_RUNNING`, which exits `3`.

### Pasted Images (`image list` / `image save`)

An image pasted into a Maestro chat reaches the agent as pixels in its context: the agent can see the screenshot, but it has no path to the file, so "save that to the repo" used to be a right-click only you could perform. These two verbs give the agent the same reach.

```bash
# What has been pasted, newest first
maestro-cli image list --limit 5
maestro-cli image list -a <agent-id> -t <tab-id> --json

# The most recent image, into the current working directory
maestro-cli image save

# By index (from `image list`) or by handle, to an exact path
maestro-cli image save 3 -o docs/screenshots/dashboard.png
maestro-cli image save 9ca2e320 -o assets/

# Every image in one conversation, into a folder
maestro-cli image save --all -t <tab-id> -o screenshots/
```

`image list` prints one image per line: index, handle, age, agent, tab, and the first line of the message it came in on.

```
  1  9ca2e320  2m ago        Maestro  Discord Message Bus  why wasn't this picked up by our Cue pipeline?
  2  f8d010b2  9h ago        Kensho   Fibonacci Ingest     notes from a verbal session, see the image
```

| Flag                  | Command | Description                                                       |
| --------------------- | ------- | ----------------------------------------------------------------- |
| `-a, --agent <id>`    | both    | Only this agent (defaults to every agent)                         |
| `-t, --tab <tab-id>`  | both    | Only this AI tab                                                  |
| `--limit <n>`         | `list`  | Maximum images to show (default: 20)                              |
| `-o, --output <path>` | `save`  | File or directory to write (default: a generated name in the cwd) |
| `--all`               | `save`  | Save every image in scope instead of just the newest              |
| `--force`             | `save`  | Overwrite an existing file named by `--output`                    |
| `--json`              | both    | Output as JSON (for scripting)                                    |

Details worth knowing:

- **Scope it with `-a` / `-t`.** With neither, the scope is every agent, so "the newest image" is whatever was pasted most recently anywhere in the fleet. An agent saving its own conversation's screenshot should pass its own agent id.
- **The target is an index, a handle, or `latest`** (the default). A handle is the leading hex of the image's content hash, which is stable, so it keeps addressing the same picture as newer images push the indexes down.
- **The extension follows the bytes, not the name you asked for.** Saving a JPEG as `shot.png` writes `shot.jpg`, because an extension that lies about the encoding is a file every downstream decoder rejects. The path actually written is what the command prints.
- **Nothing is overwritten by accident.** A generated name that collides gets a `-2`, `-3` suffix; an explicit `--output` that already exists fails until you pass `--force`.
- **With `--all`, `--output` is always a folder** and is created if it does not exist, even when the scope happens to hold a single image.
- **The Files panel refreshes itself.** After writing, `image save` nudges the tree for whichever agents own the written paths, so the image appears without waiting for the panel's timed refresh (`--json` reports them as `refreshedAgents`). The nudge is best-effort: the bytes are already on disk, so a closed desktop is not a failed save.
- **Reads come from disk, not the running app**, so these work with the desktop closed. The cost is the renderer's two-second persistence debounce: an image pasted this instant may not be on disk yet, and `image save` says so rather than guessing.

Error codes: `AGENT_NOT_FOUND`, `NO_IMAGES`, `IMAGE_NOT_FOUND`, `AMBIGUOUS_IMAGE`, `IMAGE_MISSING`, `FILE_EXISTS`, `WRITE_FAILED`, `INVALID_USAGE`.

### Timeline and User Journey

`timeline` shows what happened around an agent in one list, oldest first: agent turns from [History](./history), your actions in Maestro from the [User Journey](./history#user-journey), and git commits. It shows only the newest events, and ends with the commands that read more. Both verbs read from disk, so they work while the desktop app is closed. For a hosted agent named with `--agent`, the turns its host recorded are read from the host; if the host cannot be reached, a note says so and the rest still prints.

```bash
# The last day for one agent (default: --since 1d, newest 30 events)
maestro-cli timeline --agent <agent-id>

# Every agent, the last two hours, only lines that match
maestro-cli timeline --since 2h --grep "tooltip"

# Choose the sources: history, journey, git, computer
maestro-cli timeline --agent <agent-id> --sources history,git --tail 50

# Open one turn in full by the [entry <id>] handle a timeline line shows
maestro-cli timeline show 1a2b3c4d

# Your actions alone, filtered by kind
maestro-cli journey --agent <agent-id> --kind file.save,browser.navigate --tail 20
```

A history line looks like `2:02 PM history USER (Fix tooltip): fixed clipping [entry 1a2b3c4d]`. Commit lines carry a `[commit <sha>]` handle for `git show`.

| Option (`timeline`)  | Meaning                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `--agent <id>`       | Agent ID or name. Without it, every agent                                                 |
| `--since`, `--until` | `30m`, `2h`, `1d`, `1w`, ISO-8601, or epoch. Default: the last day                        |
| `--sources <list>`   | Default `history,journey,git`. `computer` needs [Computer History](./computer-history) on |
| `--tail <n>`         | Only the newest N events (default 30)                                                     |
| `--per-source <n>`   | Only the newest N events of each source (default 15)                                      |
| `--grep <text>`      | Only events whose line matches (regex, case-insensitive)                                  |
| `--json`             | JSON output                                                                               |

`journey` kinds are `file.open`, `file.close`, `file.save`, `file.create`, `file.rename`, `file.delete`, `browser.open`, `browser.navigate`, and `browser.close`. It also takes `--since` (ISO-8601 or epoch), `--tail` (per agent), and `--json`. Prompts can read an agent's journey file through the `{{AGENT_JOURNEY_PATH}}` template variable.

### Creating, Updating, and Removing Agents

Create, mutate, or delete agents directly from the command line. Requires the Maestro desktop app to be running.

```bash
# Create a Claude Code agent with a working directory
maestro-cli create-agent "My Agent" -d /path/to/project

# Create a Codex agent with custom model and environment variables
maestro-cli create-agent "Codex Worker" -d . -t codex --model gpt-5.3-codex --env API_KEY=abc123

# Create an agent with SSH remote execution
maestro-cli create-agent "Remote Agent" -d /home/user/project -t claude-code --ssh-remote <remote-id>

# Create an agent with all options
maestro-cli create-agent "Full Config" -d /workspace \
	-t claude-code \
	-g <group-id> \
	--nudge "Always write tests" \
	--new-session-message "You are a senior engineer working on project X" \
	--custom-path /usr/local/bin/claude \
	--custom-args "--verbose" \
	--env DEBUG=true --env LOG_LEVEL=info \
	--model opus \
	--effort high \
	--context-window 200000 \
	--provider-path /custom/provider \
	--ssh-remote <remote-id> \
	--ssh-cwd /remote/workdir \
	--auto-run-folder ~/playbooks/full-config

# Create an agent in a group. It starts from the group's defaults (see Group Settings
# below), and every flag you type overrides one of them
maestro-cli create-agent "API Worker" -g <group-id>
maestro-cli create-agent "API Worker" -g <group-id> --model opus

# Create a bare agent in a group, ignoring the group's defaults
maestro-cli create-agent "Scratch" -d /tmp/scratch -g <group-id> --no-group-defaults

# Duplicate an agent the way the Left Bar's "Duplicate..." does
maestro-cli duplicate-agent <agent-id>

# Duplicate into another directory and group, under a new name
maestro-cli duplicate-agent <agent-id> --name "Reviewer" --cwd ../other-repo -g <group-id> --json

# Remove an agent
maestro-cli remove-agent <agent-id>

# Rename an agent
maestro-cli rename-agent <agent-id> "New Name"

# Move an agent into a group (use "none" to ungroup)
maestro-cli update-agent <agent-id> --group <group-id>
maestro-cli update-agent <agent-id> --group none

# Change an agent's working directory (refused while the agent process is running)
maestro-cli update-agent <agent-id> --cwd /new/path/to/project

# Combine both in a single call
maestro-cli update-agent <agent-id> --group <group-id> --cwd /new/path

# Edit the agent's settings - the same fields as the Edit Agent modal
maestro-cli update-agent <agent-id> --nudge "Always write tests"
maestro-cli update-agent <agent-id> --new-session-message "You are a senior engineer"
maestro-cli update-agent <agent-id> --model opus --effort high --context-window 200000
maestro-cli update-agent <agent-id> --env DEBUG=true --env LOG_LEVEL=info
maestro-cli update-agent <agent-id> --custom-path /usr/local/bin/claude --custom-args "--verbose"

# Clear a field by passing an empty string; --clear-env empties the env map
maestro-cli update-agent <agent-id> --nudge ""
maestro-cli update-agent <agent-id> --clear-env

# Send the agent's provider traffic through a proxy (Headroom, LiteLLM); "none" clears it
maestro-cli update-agent <agent-id> --gateway-url http://127.0.0.1:8787
maestro-cli update-agent <agent-id> --gateway-url none

# Or use Maestro's own proxy: off | passthrough | compress | compress-early (it sets the gateway URL for you)
maestro-cli update-agent <agent-id> --proxy-mode compress
maestro-cli update-agent <agent-id> --proxy-retrieval off # do not let the model read back a shortened block (on by default)
maestro-cli models proxy status              # what it carried, saved, and shortened, and what goes past it
maestro-cli models proxy block <hash>        # a diff of one block it shortened
maestro-cli models proxy cache prune         # prune the compression cache now

# Run the agent's model on a Local Models source, behind the same provider CLI
maestro-cli models endpoints list                                          # source ids
maestro-cli update-agent <agent-id> --model-source maestro-server:<model-id>     # the Maestro model server
maestro-cli update-agent <agent-id> --model-source <source-id>:qwen3:latest --model-source-context 65536
maestro-cli update-agent <agent-id> --model-source-context 131072                # the context alone
maestro-cli agent test-run-on <agent-id>                                   # one short turn on the target
maestro-cli update-agent <agent-id> --model-source provider                      # back to the provider's model

# Tiers: where a low, medium or high task of this agent launches (repeatable; =default follows the harness again)
maestro-cli update-agent <agent-id> --tier low=maestro-server:<model-id> --tier high=provider:opus
maestro-cli update-agent <agent-id> --tier low=default

# Let the model router pick the tier and effort of each turn
maestro-cli update-agent <agent-id> --model auto

# Where the token proxy sends this agent's side requests (titles, summaries), or none
maestro-cli update-agent <agent-id> --background-requests <source-id>:<model>
maestro-cli update-agent <agent-id> --background-requests none

# Keep one agent off System One, or follow the global switch again
maestro-cli update-agent <agent-id> --system-one off
maestro-cli update-agent <agent-id> --system-one on

# Set the Claude token source (Claude Code agents only): api | tui | dynamic
maestro-cli update-agent <agent-id> --token-source tui

# Switch provider without converting (tabs keep transcripts, start fresh on Codex)
maestro-cli update-agent <agent-id> --provider codex

# Review native provider translation before applying it (desktop required)
maestro-cli update-agent <agent-id> --provider codex --dry-run --json

# Apply the reviewed plan, then inspect its operation state
maestro-cli update-agent <agent-id> --provider codex --migration-plan <plan-id> --accept-translation-limitations --json
maestro-cli update-agent <agent-id> --migration status --migration-plan <plan-id> --json

# Run a Codex agent on the codex exec transport instead of the default app-server
maestro-cli update-agent <agent-id> --codex-transport exec

# Peers: who this agent may consult (r) or delegate to (w) without being told to
maestro-cli update-agent <agent-id> --peer docs-agent:r --peer release-agent:rw
maestro-cli update-agent <agent-id> --peer-note "docs-agent:Ask about public API wording"
maestro-cli update-agent <agent-id> --peer legacy-agent:none     # exclude it from a group grant
maestro-cli update-agent <agent-id> --remove-peer docs-agent     # delete the row
maestro-cli update-agent <agent-id> --group-peers rw --worktree-peers r
maestro-cli update-agent <agent-id> --all-peers r
maestro-cli update-agent <agent-id> --group-peers off

# This agent's own specialty, shown to every agent that can reach it ("" clears)
maestro-cli update-agent <agent-id> --peer-description "Owns API design and backend services"

# Peers can be set when the agent is created, too (the specialty cannot: use update-agent)
maestro-cli create-agent "Docs Worker" -d . --peer docs-agent:r --group-peers rw

# How many consults and delegations the agents working on one of your messages may make (0 switches them off)
maestro-cli settings set maxConsultationsPerTurn 10

# Agent Resilience and the Codex reset credit (true | false | default)
maestro-cli update-agent <agent-id> --retry-on-availability false --retry-on-token-exhaustion default
maestro-cli update-agent <agent-id> --codex-auto-reset true

# Directories outside the working directory the agent may use: <path> is read-only, <path>:rw can write
maestro-cli update-agent <agent-id> --additional-dir ~/notes --additional-dir ~/shared:rw
maestro-cli update-agent <agent-id> --clear-additional-dirs

# Switch an environment variable off without deleting it, and back on
maestro-cli update-agent <agent-id> --env-park OPENAI_API_KEY
maestro-cli update-agent <agent-id> --env-unpark OPENAI_API_KEY

# Drive an agent through its provider's native protocol (Edit Agent's Control Mode)
maestro-cli update-agent <agent-id> --control-mode native

# Update SSH execution config (use "none" to revert to local)
maestro-cli update-agent <agent-id> --ssh-remote <remote-id> --ssh-cwd /remote/workdir
maestro-cli update-agent <agent-id> --ssh-remote none
maestro-cli update-agent <agent-id> --sync-history-to-remote true
```

`update-agent` mutates an existing agent in place, writing the same live desktop Session the Edit Agent modal edits (not the per-agent config store that `settings agent set` writes). Read the current values back with `maestro-cli show agent <id> --json`.

`show agent` also prints the environment the agent is spawned with, with the layer each value came from (`global`, `agent`, `session` or `gateway`) and any layer it overrode. Secret values (keys, tokens, passwords) are masked unless you pass `--show-secrets`, as `settings list` does. Parked variables are listed apart. `--json` carries the same data as `effectiveEnv` and `parkedEnvVars`.

A [hosted agent](./federation) runs with its host's global and provider-level variables, which this computer does not know. For such an agent only the agent's own variables are listed, and `effectiveEnvPartial` (null for every other agent) names the `host`, the layers it fills itself (`hostLayers`), and the secrets it holds without sending their values (`withheld`).

`show agent` also answers "who can this agent reach?". Its `peers` object lists the stored rows (with their access and notes), the two derived grants and whether each is on, and the **resolved** roster, each entry labeled with its source (`explicit`, `group`, or `worktree`). The resolved roster is the list the agent actually receives in its system prompt, so it can differ from the rows you configured. See [Agent Delegation](./agent-delegation).

The group update reuses the same write path as drag-and-drop in the Left Bar. The cwd update moves the agent as a whole: the working directory, the project root the Files panel and Edit dialog read, and an Auto Run folder that lives inside the old directory all follow the new path (an Auto Run folder elsewhere is left where you put it). Provider conversations stored under the old path may not resume from the new one. Stop the agent before changing its cwd or SSH config; the underlying PTY's working directory and spawn target are fixed at launch time, so the renderer refuses those updates while the agent is busy or its process is alive and surfaces the reason on stderr. The remaining settings (nudge, messages, model, effort, env, token source, etc.) are spawn-time values and apply on the next launch, so they are accepted even while the agent is running.

For text fields, passing an empty string (for example `--nudge ""`) clears the field. `--env` replaces the environment map with the provided pairs; `--clear-env` empties it. `--gateway-url` sets the agent's [Local Models gateway](/local-models#gateway): the URL becomes the provider's base-URL variable (`ANTHROPIC_BASE_URL` for Claude Code, `OPENAI_BASE_URL` for Codex) the next time the agent starts, unless the agent's own environment variables already set that variable. It is refused for a provider that cannot use a gateway (Copilot CLI ignores base-URL variables), and an agent on an SSH remote does not start with a loopback gateway, because the remote host cannot reach it. `--model-source` sets where the agent's model runs, the Model source picker on the Models tab: `provider` is the provider's own model, and `<source id>:<model>` is a model on a Local Models source (`maestro-server` for the Maestro model server, or an id from `models endpoints list`). The source's id ends at the first colon, so a model name may hold one. The agent keeps its provider's CLI and only the model behind it changes. The target is refused for a provider whose CLI Maestro cannot point at another model server, for a source id that names nothing, and for a context under 40960 tokens. Whether the source serves the model is not asked at this point: `agent test-run-on` sends one short turn to find out, and a launch that cannot run on its target is refused by name, never moved to the provider's model. While the target is a source, `--gateway-url` and `--proxy-mode` are refused (clearing them is not), because a gateway routes requests to the provider. `show agent --json` reports the target as `runOn`, with `runOnSpec` in the spelling `--model-source` takes. `--context-window 0` (or `none`) clears the context-window override. `--token-source` only carries meaning for Claude Code agents: `api` uses `claude --print` (per-token API credit), `tui` drives the maestro-p TUI (Max-plan quota), and `dynamic` starts on the TUI and falls back to API when a usage window hits its limit. The `tui` and `dynamic` modes need the [maestro-p helper](https://runmaestro.ai/maestro-p/) on PATH; it is bundled locally, but for SSH remotes it must be installed on the remote host. See [Provider Notes](/provider-notes#token-source). `--codex-transport` only carries meaning for Codex agents: `app-server` (the default) streams reasoning and lets a running chat turn be steered, on this machine or an SSH remote (which needs a `codex` there that has `app-server`), and `exec` explicitly opts out to `codex exec`. Image, Auto Run, and Cue turns keep using `codex exec` either way. `--control-mode` is Edit Agent's Control Mode: `native` drives the agent through its provider's native protocol (streamed events, the provider's own approval prompts and questions, and steering where the provider supports it), and `current` (the default) keeps the usual CLI flow. It applies only to providers with native control (Claude Code, Copilot CLI, Hermes, Antigravity, Pi, Oh My Pi, Grok, Qwen3 Coder, Factory Droid) and only on this machine: an agent saved with `native` over SSH has each turn refused until SSH is off, and the command says so. `create-agent --control-mode` and `duplicate-agent` (which keeps the source's mode) set it on a new agent; `show agent <id> --json` reads it back as `harnessControlMode`.

The rest of the Models tab, and the settings the Edit Agent form groups under Resilience and Directories, have flags too:

- `--tier <low|medium|high>=<target>` repeats, one per tier. A target is `<source id>:<model>`, `provider` (the agent's own model), `provider:<model>`, or `default` to follow the harness default again. `models tiers options <harness>` lists what a harness can launch a tier on. `show agent --json` reports each tier with the layer it came from (`agent`, `harness-default` or `built-in`). See [Local Models](/local-models#tiers).
- `--model auto` sends each turn on the Auto model: the router picks the tier and effort per turn, and the transcript labels the turn with what it chose. Dry-run a prompt with `maestro-cli s1 route "<prompt>"`.
- `--background-requests` and `--system-one` change one agent only. `--system-one off` makes that agent's `s1` verbs refuse, and its system prompt stops mentioning them; `on` returns it to the global "Let agents use System One" switch.
- `--retry-on-availability`, `--retry-on-token-exhaustion`, `--codex-auto-reset` and `--codex-keep-alive` take `true`, `false` or `default`. `default` removes the agent's own choice so the app default applies again. The two retries are on by default, so `default` and `false` differ.
- `--additional-dir` replaces the whole list (repeat it for several directories) and `--clear-additional-dirs` empties it.
- `--env-park KEY` keeps the variable in the agent's settings and stops spawning with it, the Edit Agent toggle for the same thing. `--env-unpark KEY` reverses it. Neither is for `--clear-env`, which deletes. `show agent` lists parked variables apart from the effective environment.
- `--share-history-to-project-dir` is for an agent whose project another Maestro install controls: it mirrors History entries into the project's `.maestro/history/` folder. The agent must be stopped.

`--provider` on its own is a plain switch, the same as Edit Agent with **Convert memory and session history** unchecked: tabs keep their transcripts, each starts a fresh conversation on the new provider, and switching back resumes the old one. Provider-specific settings are parked per provider and restored on the way back. JSON output reports `converted: false` and any `notices` (queued messages whose model or effort could not carry across).

`--convert` opts into the desktop's native conversation translation flow; every translation option below implies it. Review it with `--dry-run --json`, take the returned `plan.id`, then apply that ID with `--migration-plan` and `--accept-translation-limitations` if you accept the reported limits (`--force` is an alias). Acceptance does not bypass a blocked plan. `--migration` supports `plan`, `apply`, `status`, `recover`, and `rollback`; `--translation-resource` selects an individual user resource and is repeatable. Tabs, transcripts, drafts, queued messages, and file previews are preserved. This changes the agent's active provider. Inspect the reported state and exit status before reporting completion; a deferred or failed switch exits nonzero. Provider translation requires a matching desktop build and is refused by a headless host without changing agent state. See [Provider Notes](/provider-notes#switching-providers-with-memory-and-session-carry) for supported versions and remaining limitations, and [Switching Providers](/multi-provider#switching-providers) for the Edit Agent side of the same switch.

`update-agent` refuses these before it sends anything:

- `Provider migration must be a separate operation from settings, directory, group or SSH edits.` Run `--provider` or `--migration` on its own.
- `--dry-run requires --provider.`
- `--migration-plan requires --provider or --migration.` and `--migration-plan must be a nonempty reviewed operation ID.`
- `Invalid migration action.` for a `--migration` value other than the five above.
- `Invalid provider "<type>". Must be one of: ...` for an unknown provider.

When the desktop answers with an error, most often because its build does not match the CLI, the desktop's message is followed by a hint. A plain switch fails with `... Switching without conversion requires a matching desktop build.` and a conversion with `... Provider translation requires a matching desktop build; no legacy provider switch was attempted.`

Read a tab's provider back with `maestro-cli tab show <tab-id>`. The **Provider** row is what the tab runs on, **Agent default** is the agent's provider, **Provider pin** is `inherited` unless the tab keeps its own provider (a reopened saved conversation, see [Tabs that keep their own provider](/multi-provider#tabs-that-keep-their-own-provider)), and **Turn provider** is the provider its current or last turn was sent on. No verb sets a tab's provider.

| Flag                                    | Description                                                                                                                                                                                     | Default |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `-g, --group <id>`                      | Move the agent to this group; supports partial IDs. Use `none` (or `null`) to ungroup                                                                                                           | -       |
| `-d, --cwd <path>`                      | New working directory (resolved to absolute). Agent must be stopped                                                                                                                             | -       |
| `--ssh-remote <id-or-name>`             | SSH remote (ID or name) for remote execution. Use `none` to revert to local. Agent must be stopped                                                                                              | -       |
| `--ssh-cwd <path>`                      | Working directory override on the SSH remote. Agent must be stopped                                                                                                                             | -       |
| `--sync-history-to-remote <bool>`       | Sync history entries to `.maestro/history/` on the remote host                                                                                                                                  | -       |
| `--nudge <message>`                     | Nudge message appended to every message you type (not to dispatch or automation). Empty string clears                                                                                           | -       |
| `--auto-drive <instructions>`           | What a model answers for you when a turn ends, or "on" / "off" (empty string removes it)                                                                                                        | -       |
| `--auto-drive-model <source>`           | Model that reads the reply for Auto Drive: a `models assign` source, or "default" for the auto-drive task's own                                                                                 | -       |
| `--new-session-message <message>`       | Message prefixed to the first message of new sessions. Empty string clears                                                                                                                      | -       |
| `--custom-path <path>`                  | Override the agent binary path. Empty string clears                                                                                                                                             | -       |
| `--custom-args <args>`                  | Custom CLI arguments. Empty string clears                                                                                                                                                       | -       |
| `--env <KEY=VALUE>`                     | Set an environment variable (repeatable; replaces the env map)                                                                                                                                  | -       |
| `--clear-env`                           | Clear all per-agent environment variables                                                                                                                                                       | -       |
| `--model <model>`                       | Model override (e.g. sonnet, opus; `auto` lets the model router pick each turn). Empty string clears                                                                                            | -       |
| `--effort <level>`                      | Effort/reasoning level override. Empty string clears                                                                                                                                            | -       |
| `--context-window <size>`               | Context window size in tokens. `0` or `none` clears                                                                                                                                             | -       |
| `--token-source <mode>`                 | Claude Code token source: `api`, `tui`, or `dynamic` (Claude Code agents only)                                                                                                                  | -       |
| `--maestro-p-path <path>`               | Override the maestro-p binary path. Empty string clears                                                                                                                                         | -       |
| `--codex-transport <transport>`         | Codex transport: `app-server` (default: streams reasoning, enables steering a running turn) or `exec`. Codex agents only                                                                        | -       |
| `--control-mode <mode>`                 | Control Mode: `current` (default) or `native` (the provider's native protocol). Local only; agents with native control                                                                          | -       |
| `--provider <type>`                     | Switch the agent to another provider without converting (desktop required)                                                                                                                      | -       |
| `--force`                               | Alias for `--accept-translation-limitations`                                                                                                                                                    | -       |
| `--json`                                | Machine-readable JSON output                                                                                                                                                                    | -       |
| `--gateway-url <url\|none>`             | Local Models gateway: a proxy this agent's provider traffic goes through. `none` clears                                                                                                         | -       |
| `--proxy-mode <mode>`                   | [Maestro's own proxy](/local-models#the-maestro-proxy) for this agent: `off`, `passthrough`, `compress` or `compress-early`. Not with `--gateway-url`                                           | -       |
| `--proxy-retrieval <on\|off>`           | Whether the model may ask the proxy for the original lines of a block it shortened (default `on`). Used only in the compress modes                                                              | -       |
| `--model-source <target>`               | [Model source](/local-models#model-source): `provider` (clears a target), or `<source id>:<model>` on a Local Models source                                                                     | -       |
| `--model-source-context <tokens>`       | Context size for the model source (at least 40960). Alone, it changes the current target's context                                                                                              | -       |
| `--tier <tier=target>`                  | Where a `low`, `medium` or `high` task of this agent launches (repeatable): `low=<source id>:<model>`, `high=provider:<model>`, `medium=provider`, or `low=default` to follow the harness again | -       |
| `--background-requests <target>`        | Where the token proxy sends this agent's side requests: `<source id>:<model>`, or `none`. Claude Code agents on the proxy only                                                                  | -       |
| `--system-one <on\|off>`                | Whether this agent may ask System One with `s1`: `off` for this agent only, `on` follows the global switch                                                                                      | -       |
| `--peer <agent:access>`                 | Set one explicit peer row (repeatable). `access` is `r` (consult), `w` (delegate), `rw`, or `none` (exclude the peer from a group or worktree grant)                                            | -       |
| `--peer-note <agent:text>`              | Set a row's note, the hint the agent reads for when to reach that peer (repeatable). Needs an existing row or a `--peer` beside it. Empty text clears                                           | -       |
| `--remove-peer <agent>`                 | Delete a peer row (repeatable). Not the same as `none`: a deleted row lets the group and worktree grants apply again                                                                            | -       |
| `--group-peers <r\|w\|rw\|off>`         | Grant access to every other agent in the same group, resolved live. `off` clears                                                                                                                | -       |
| `--worktree-peers <r\|w\|rw\|off>`      | Grant access to the agent's worktree family: parent, sibling and child worktrees, resolved live. `off` clears                                                                                   | -       |
| `--all-peers <r\|w\|rw\|off>`           | Grant access to every other agent, including agents created later, resolved live. `off` clears                                                                                                  |
| `--peer-description <text>`             | This agent's own specialty, the **How peers see this agent** field of the Peers tab. Every agent that can reach it reads it. Empty text clears                                                  | -       |
| `--bookmark <bool>`                     | Bookmark the agent in the Left Bar (`true` or `false`)                                                                                                                                          | -       |
| `--retry-on-availability <bool>`        | Agent Resilience: resend a turn the provider refused as overloaded. `default` drops the choice, which is on                                                                                     | -       |
| `--retry-on-token-exhaustion <bool>`    | Agent Resilience: resend a turn refused for a spent quota once it resets. `default` drops the choice, which is on                                                                               | -       |
| `--codex-auto-reset <bool>`             | Spend a Codex rate-limit reset credit when the quota is exhausted. `default` drops the choice. Codex agents only                                                                                | -       |
| `--codex-keep-alive <bool>`             | Renew the agent's Codex login while it is idle. On by default; `default` drops the choice. Codex agents only                                                                                    |
| `--additional-dir <path[:access]>`      | A directory outside the working directory the agent may use (repeatable; replaces the list): `<path>` is read-only, `<path>:rw` adds write                                                      | -       |
| `--clear-additional-dirs`               | Remove every additional directory                                                                                                                                                               | -       |
| `--env-park <KEY>`                      | Switch an environment variable off without deleting it (repeatable): kept and editable, never spawned with                                                                                      | -       |
| `--env-unpark <KEY>`                    | Switch a parked environment variable back on (repeatable)                                                                                                                                       | -       |
| `--share-history-to-project-dir <bool>` | Mirror History entries into the local project's `.maestro/history/`, for an agent another Maestro controls. Agent must be stopped                                                               | -       |
| `--convert`                             | With `--provider`: convert native conversations and project memory too (opt-in)                                                                                                                 | -       |
| `--project-resources`                   | Install native project resources and add local git exclude entries                                                                                                                              | -       |
| `--dry-run`                             | Plan translation without native writes; requires `--provider`                                                                                                                                   | -       |
| `--accept-translation-limitations`      | Accept the reported conversion limits; blocked plans remain blocked                                                                                                                             | -       |
| `--migration <action>`                  | Plan, apply, inspect status, recover, or roll back a migration                                                                                                                                  | -       |
| `--migration-plan <id>`                 | Apply a reviewed plan or inspect, recover, or roll back a specific operation                                                                                                                    | -       |
| `--translation-resource <path>`         | Include one selected user resource; repeatable, without importing account-global data                                                                                                           | -       |

The flag table below covers `create-agent`:

| Flag                               | Description                                                                                                                                                                                                                      | Default                    |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `-d, --cwd <path>`                 | Working directory for the agent. Required unless `--group` names a group whose defaults set one                                                                                                                                  | -                          |
| `-t, --type <type>`                | Agent type: any provider id Maestro lists (`claude-code`, `codex`, `opencode`, `factory-droid`, `copilot-cli`, `antigravity`, `qwen3-coder`, `grok`, `hermes`, `pi`, `omp`); `maestro-cli create-agent --help` has the full list | `claude-code`              |
| `-g, --group <id>`                 | Group to assign the agent to; partial IDs work. The agent starts from the group's defaults and every flag you pass overrides one                                                                                                 | -                          |
| `--no-group-defaults`              | Create a bare agent in `--group`, ignoring the group's defaults. No effect without `--group`                                                                                                                                     | -                          |
| `--nudge <message>`                | Nudge message appended to every message you type (not to dispatch or automation)                                                                                                                                                 | -                          |
| `--auto-drive <instructions>`      | What a model answers for you when a turn ends; "on" starts from a default                                                                                                                                                        | -                          |
| `--auto-drive-model <source>`      | Model that reads the reply for Auto Drive: a `models assign` source (default: the auto-drive task's own)                                                                                                                         | -                          |
| `--new-session-message <message>`  | Message prefixed to first message in new sessions                                                                                                                                                                                | -                          |
| `--custom-path <path>`             | Custom binary path for the agent CLI                                                                                                                                                                                             | -                          |
| `--custom-args <args>`             | Custom CLI arguments                                                                                                                                                                                                             | -                          |
| `--env <KEY=VALUE>`                | Environment variable (repeatable)                                                                                                                                                                                                | -                          |
| `--model <model>`                  | Model override (e.g., sonnet, opus; `auto` lets the model router pick each turn)                                                                                                                                                 | -                          |
| `--effort <level>`                 | Effort/reasoning level override                                                                                                                                                                                                  | -                          |
| `--context-window <size>`          | Context window size in tokens                                                                                                                                                                                                    | -                          |
| `--provider-path <path>`           | Custom provider path                                                                                                                                                                                                             | -                          |
| `--ssh-remote <id-or-name>`        | SSH remote (ID or name) for remote execution                                                                                                                                                                                     | -                          |
| `--ssh-cwd <path>`                 | Working directory override on the SSH remote                                                                                                                                                                                     | -                          |
| `--codex-transport <transport>`    | Codex transport: `app-server` (default: streams reasoning, enables steering a running turn) or `exec`. Codex agents only                                                                                                         | -                          |
| `--control-mode <mode>`            | Control Mode: `current` (default) or `native` (the provider's native protocol). Local only; agents with native control                                                                                                           | -                          |
| `--sync-history-to-remote <bool>`  | Sync history entries to `.maestro/history/` on the remote host (`true` or `false`; needs `--ssh-remote`)                                                                                                                         | -                          |
| `--auto-run-folder <path>`         | Auto Run / playbooks folder for this agent                                                                                                                                                                                       | `<cwd>/.maestro/playbooks` |
| `--gateway-url <url\|none>`        | [Local Models gateway](/local-models#gateway), as on the New Agent Models tab. Checked against the provider like `update-agent --gateway-url`. Choose a proxy mode afterwards with `update-agent --proxy-mode`                   | -                          |
| `--model-source <target>`          | Where the model runs, as on the New Agent Models tab: `provider` (default), or `<source id>:<model>` on a Local Models source. Checked like `update-agent --model-source`                                                        | -                          |
| `--model-source-context <tokens>`  | Context size the harness is told a `--model-source` source has (at least 40960; default: the model's catalog context on the Maestro model server, elsewhere the context the source reports for the model, else 40960)            | -                          |
| `--peer <agent:access>`            | Set one explicit peer row (repeatable), as `update-agent --peer` does: `r`, `w`, `rw` or `none`                                                                                                                                  | -                          |
| `--peer-note <agent:text>`         | Set the note on a peer row (repeatable)                                                                                                                                                                                          | -                          |
| `--group-peers <r\|w\|rw\|off>`    | Grant access to every other agent in the same group, resolved live                                                                                                                                                               | -                          |
| `--worktree-peers <r\|w\|rw\|off>` | Grant access to the agent's worktree family, resolved live                                                                                                                                                                       | -                          |
| `--all-peers <r\|w\|rw\|off>`      | Grant access to every other agent, including agents created later, resolved live                                                                                                                                                 |
| `--background`                     | Create the agent without selecting it in the Left Bar                                                                                                                                                                            | -                          |
| `--focus`                          | Select the new agent after creating it (default)                                                                                                                                                                                 | -                          |
| `--json`                           | Machine-readable JSON output                                                                                                                                                                                                     | -                          |

`duplicate-agent <agent>` copies what the Left Bar's **Duplicate...** copies, through the same rules the New Agent modal prefills from: provider, working directory, group, additional directories, nudge and new session messages, Auto Drive, custom path, args, env vars, model, effort, context window and provider path, Adaptive Mode, Agent Resilience, Codex automatic resets and transport, and the SSH remote. It does not copy tabs, history, the Auto Run folder (the copy gets `<cwd>/.maestro/playbooks`), or SSH history-sync flags. A name already in use is refused, as in the modal; sharing the source's directory prints a warning. The Pianola manager cannot be duplicated. Read the copy back with `show agent <new-id> --json`: the text view shortens the nudge and new session messages and leaves out the SSH remote. Additional directories are not in either view yet.

| Flag                | Description                                                                     | Default                |
| ------------------- | ------------------------------------------------------------------------------- | ---------------------- |
| `-n, --name <name>` | Name for the copy                                                               | `<source name> (Copy)` |
| `-g, --group <id>`  | Group ID or prefix for the copy                                                 | the source's group     |
| `-d, --cwd <path>`  | Working directory for the copy; a remote path, taken as typed, for an SSH agent | the source's directory |
| `--background`      | Create the copy without selecting it in the Left Bar                            | -                      |
| `--focus`           | Select the copy after creating it (default)                                     | -                      |
| `--json`            | Machine-readable JSON output                                                    | -                      |

### Creating, Updating, and Removing Groups

Manage Left Bar groups from the command line, including their appearance and nesting, so a bootstrap script or CI job can reproduce a whole workspace layout without anyone clicking through the desktop UI. Requires the Maestro desktop app to be running. Use a group ID with `create-agent -g` or `update-agent --group` to place agents into it, and `update-agent --group none` to move an agent back out.

```bash
# Create a group
maestro-cli create-group "Backend"

# Create a group with an emoji icon
maestro-cli create-group "Backend" -e 🔧

# Create a group with a built-in icon and a label color
maestro-cli create-group "Backend" --icon rocket --color '#EF4444'

# Create a group nested inside a root group
maestro-cli create-group "API" --parent <root-group-id>

# Machine-readable output (returns the new group ID and its stored appearance)
maestro-cli create-group "Backend" --json

# Change a group's name, icon, and color
maestro-cli update-group <group-id> --name "Frontend" --icon layers --color '#3B82F6'

# Move a group inside a root group, or promote it back to the top level
maestro-cli update-group <group-id> --parent <root-group-id>
maestro-cli update-group <group-id> --clear-parent

# Remove appearance you set earlier
maestro-cli update-group <group-id> --clear-icon --clear-color

# Fold a group in the Left Bar, or unfold it
maestro-cli update-group <group-id> --collapse
maestro-cli update-group <group-id> --expand

# Hide a group from the Left Bar (its agents stay reachable), or show it again
maestro-cli update-group <group-id> --hide
maestro-cli update-group <group-id> --show

# Remove an (empty) group
maestro-cli remove-group <group-id>

# Remove a group that still has agents (ungroups them first)
maestro-cli remove-group <group-id> --force

# Rename a group (kept for backward compatibility; update-group --name does the same)
maestro-cli rename-group <group-id> "Frontend"
```

Removing a group never deletes the agents inside it: the desktop ungroups any members (moves them to no group) and then removes the group. `remove-group` refuses a non-empty group unless you pass `--force`, so you don't accidentally scatter a populated group. Group IDs support partial-ID resolution.

#### Group appearance

`--emoji` and `--icon` are mutually exclusive: a group shows one or the other. `--color` combines with either, and it is also fine on its own.

Built-in icon IDs: `folder`, `briefcase`, `rocket`, `code`, `star`, `heart`, `lightbulb`, `target`, `calendar`, `book`, `layers`, `shield`, `wrench`, `palette`, `archive`, `zap`. Icons contributed by a plugin use their namespaced ID (`my-plugin/my-pack/my-icon`) and round-trip unchanged.

Colors are `#RRGGBB` hex values, normalized to uppercase before they are stored, or a plugin's namespaced color ID.

Notes on behavior:

- **Nothing half-applies.** Every flag is validated before the command talks to the desktop, so an invalid icon or color leaves the group exactly as it was.
- **Clearing is explicit.** Passing `--icon` never silently drops an emoji you set earlier, and vice versa; use the `--clear-*` flags to remove a value. `--clear-emoji` restores the default folder emoji. `--clear-parent` promotes a nested group to the top level.
- **Writes are verified.** After the desktop reports success, the CLI reads the group back from storage and confirms it matches what you asked for. If a desktop app older than your CLI accepted the command and ignored the icon or color, the command fails with a version-mismatch message instead of reporting a success that did not happen.
- **Icon and color survive the Groups+ feature gate.** Turning Groups+ off falls back to the legacy emoji presentation but does not discard stored icon and color; turning it back on restores them.
- Group nesting is one level deep: a root group can hold child groups, but a child group cannot hold its own children.

`maestro-cli list groups --json` reports `icon`, `color`, `parentGroupId`, and `collapsed` alongside the existing fields, so a script can read back exactly what it set.

There is no reorder verb: the Left Bar sorts groups and agents by name, and a drag only changes membership. Move an agent with `update-agent --group` (its worktree children travel with it), and a group with `update-group --parent` / `--clear-parent`.

`create-group` flags:

| Flag                  | Description                                                             | Default |
| --------------------- | ----------------------------------------------------------------------- | ------- |
| `-e, --emoji <emoji>` | Emoji icon for the group. Mutually exclusive with `--icon`              | -       |
| `--icon <icon-id>`    | Built-in icon ID or a plugin icon ID. Mutually exclusive with `--emoji` | -       |
| `--color <color>`     | Label color as `#RRGGBB`, or a plugin color ID                          | -       |
| `--parent <group-id>` | Create inside this root group                                           | -       |
| `--json`              | Machine-readable JSON output                                            | -       |

`update-group` flags:

| Flag                  | Description                                                             | Default |
| --------------------- | ----------------------------------------------------------------------- | ------- |
| `-n, --name <name>`   | New group name                                                          | -       |
| `-e, --emoji <emoji>` | Emoji icon for the group. Mutually exclusive with `--icon`              | -       |
| `--icon <icon-id>`    | Built-in icon ID or a plugin icon ID. Mutually exclusive with `--emoji` | -       |
| `--color <color>`     | Label color as `#RRGGBB`, or a plugin color ID                          | -       |
| `--parent <group-id>` | Move the group inside this root group                                   | -       |
| `--clear-emoji`       | Reset the emoji to the default folder                                   | -       |
| `--clear-icon`        | Remove the icon                                                         | -       |
| `--clear-color`       | Remove the label color                                                  | -       |
| `--clear-parent`      | Promote the group to the top level                                      | -       |
| `--collapse`          | Fold the group in the Left Bar. Mutually exclusive with `--expand`      | -       |
| `--expand`            | Unfold a collapsed group in the Left Bar                                | -       |
| `--json`              | Machine-readable JSON output                                            | -       |

`remove-group` flags:

| Flag          | Description                                               | Default |
| ------------- | --------------------------------------------------------- | ------- |
| `-f, --force` | Delete even if the group still has agents (ungroups them) | -       |
| `--json`      | Machine-readable JSON output                              | -       |

### Group Settings

A group holds a **profile**: the settings a new agent created in it starts with, plus the text of the group's pill label in the Left Bar. These two verbs are the command-line twin of the **Group Settings** dialog (see [Groups](./features#groups)). The profile is copied into an agent when the agent is created. Nothing reads it while an agent runs.

```bash
# What would a new agent in this group get?
maestro-cli group-settings <group-id>
maestro-cli group-settings <group-id> --json

# Set defaults with the same flags update-agent uses
maestro-cli update-group-settings <group-id> --provider claude-code --model opus --effort high
maestro-cli update-group-settings <group-id> --env CLAUDE_CONFIG_DIR=~/.claude-work
maestro-cli update-group-settings <group-id> --nudge "Always write tests" --cwd /work/api
maestro-cli update-group-settings <group-id> --group-peers rw --peer docs-agent:r

# Clear one default with an empty string, or all of them with --clear
maestro-cli update-group-settings <group-id> --nudge ""
maestro-cli update-group-settings <group-id> --clear

# The pill label: set it, or return to the automatic abbreviation with ""
maestro-cli update-group-settings <group-id> --short-label "API"
maestro-cli update-group-settings <group-id> --short-label ""
maestro-cli update-group-settings <group-id> --lead "Isabelle Quinn"
maestro-cli update-group-settings <group-id> --lead none

# Also write this call's changes into the agents already in the group
maestro-cli update-group-settings <group-id> --model sonnet --publish
maestro-cli update-group-settings <group-id> --model sonnet --publish --yes

# Lifecycle prompts: Onboarding when an agent joins, Offboarding before one leaves
maestro-cli update-group-settings <group-id> --onboarding on --onboarding-prompt @setup.md --onboarding-tier low
maestro-cli update-group-settings <group-id> --offboarding on --offboarding-prompt "Stop the servers you started" --offboarding-timeout 10
maestro-cli update-group-settings <group-id> --offboarding-runs-in ops-agent --offboarding-events worktree
maestro-cli update-group-settings <group-id> --onboarding clear

# Run a lifecycle prompt now, on one agent of the group (removes nothing)
maestro-cli run-group-lifecycle <group-id> onboarding --agent <agent-id>
```

`maestro-cli open group-settings --group <group-id>` opens the dialog itself. Add `--tab lifecycle` (or `general`, `provider`, `models`, `peers`, `ssh`) to open it on one tab.

`group-settings` prints the group's defaults, or **no defaults** when it holds none, and its pill label. When the group has no label of its own, the abbreviation Maestro derives from the name is printed and marked as automatic. It reads the stored group and does not need the app to be running. `--json` returns `group` with `defaults`, `lifecycle`, `shortLabel`, `badgeLabel` and `badgeLabelSource` (`custom` or `automatic`). It also lists the group's [Onboarding and Offboarding](./group-lifecycle) prompts.

`update-group-settings` needs the desktop app. It accepts the settings flags of [`update-agent`](#creating-updating-and-removing-agents) that map to a default (`--provider`, `--cwd`, `--nudge`, `--auto-drive`, `--auto-drive-model`, `--new-session-message`, `--custom-path`, `--custom-args`, `--env`, `--clear-env`, `--model`, `--effort`, `--context-window`, `--gateway-url`, `--proxy-mode`, `--background-requests`, `--model-source`, `--tier`, `--system-one`, the five peer flags, `--ssh-remote`, `--ssh-cwd`, and the rest), and it builds the profile with the same validation the dialog uses, so a flag and a click store the same thing. A provider-bound value for a group with no provider, or for another provider, is refused by name.

Notes on behavior:

- **An empty string clears one field**, as in `update-agent`. `--provider none` clears the group's provider, and changing the provider resets the values that belong to the old one.
- **`--short-label <text>`** sets the pill label. It is at most 12 characters, and the command refuses a longer one. An empty string clears it back to the automatic abbreviation.
- **`--lead <agent|none>`** sets the [Group Lead](./agent-delegation#group-leads): one of the group's members, by id, id prefix or name. `none` removes it. An agent that is not in the group is refused. Naming a lead is all it takes: its members can consult it, it can consult and delegate to them and to the leads of nested groups, and leads can consult one another. Like the pill label, the lead is a property of the group: it is never copied into a new agent or published.
- **`--clear`** removes every default. It does **not** touch the pill label, which is group display state and not an agent default. It cannot be combined with other default flags or with `--publish`.
- **`--publish`** also writes this call's diff into the group's existing agents, by the same rules as the dialog's **Publish** button: only the fields this call changed are written, the provider, working directory and SSH remote are never written, environment variables merge by key, and list fields replace the agent's own list. `--short-label` is never published and combining it with `--publish` is not an error. The command prints the agents changed, the fields that replaced a list, and the fields skipped as unpublishable.
- **There is no undo on the command line.** `--publish` prints the count and, without `--yes`, asks for confirmation on a terminal. A caller with no terminal must pass `--yes`. The desktop also raises the dialog's **Undo** toast.
- **A worktree group is refused.** Its agents are made by `create-worktree`, which copies the parent agent.
- **Lifecycle prompts are not defaults.** The `--onboarding-*` and `--offboarding-*` flags write the group's Onboarding and Offboarding prompts in the same call. They are read when an agent joins or leaves, never copied into an agent, never published, and `--clear` leaves them alone. A prompt that is on with no text, a hook that is on with no events, and a `--*-runs-in` agent that does not exist are refused by name.
- **`run-group-lifecycle <group> <onboarding|offboarding> --agent <agent>`** runs the stored prompt now on one agent of the group, whether the hook is on or not, and prints the tab it was queued in. An Offboarding run removes nothing. It needs the desktop app.
- **`remove-agent` waits on Offboarding.** When the agent's group runs an Offboarding prompt for it, the app runs that turn first and removes the agent when it ends or its time limit passes. `remove-agent` returns at once and says so (with `offboarding: { groupId, groupName, timeoutMinutes }` under `--json`) instead of reporting the agent removed. Only the app's **Remove now, skip Offboarding** ends the wait early.
- **`create-agent --group` reads the profile.** See the examples above. With `--json`, `create-agent` reports `seededFromGroup: <id> | null`, and `seedSkipped` when a default could not be applied (for example, an SSH remote that no longer exists).

`update-group-settings` flags that are not shared with `update-agent`:

| Flag                                                                        | Description                                                                                                                           | Default        |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `--short-label <text>`                                                      | Text for the group's pill label, at most 12 characters. Empty string returns to the automatic abbreviation. Never copied or published | -              |
| `--lead <agent\|none>`                                                      | Set the Group Lead: a member agent (id, id prefix or name), or `none` for no lead. A property of the group: never copied or published |
| `--clear`                                                                   | Remove the defaults entirely. Leaves `--short-label` alone. Cannot be combined with other defaults or `--publish`                     | -              |
| `--publish`                                                                 | Also write this call's changes into the agents already in the group                                                                   | -              |
| `--yes`                                                                     | Confirm a `--publish` without asking                                                                                                  | -              |
| `--onboarding <on\|off\|clear>`, `--offboarding <on\|off\|clear>`           | Turn a lifecycle prompt on or off (the prompt is kept), or remove it                                                                  | -              |
| `--onboarding-prompt <text\|@file>`, `--offboarding-prompt <text\|@file>`   | The prompt. `@path` reads it from a file                                                                                              | -              |
| `--onboarding-events <list>`, `--offboarding-events <list>`                 | Which agents fire it, comma separated: `agent`, `worktree`                                                                            | both           |
| `--onboarding-runs-in <self\|agent>`, `--offboarding-runs-in <self\|agent>` | The agent that runs it: `self` (the agent joining or leaving) or another agent                                                        | self           |
| `--onboarding-tab <name>`, `--offboarding-tab <name>`                       | The tab it runs in. Empty string resets                                                                                               | the stage name |
| `--onboarding-tier <tier>`, `--offboarding-tier <tier>`                     | `default`, `low`, `medium`, or `high`                                                                                                 | default        |
| `--offboarding-timeout <minutes>`                                           | Minutes removal waits for the Offboarding turn, 1 to 60. Empty string resets                                                          | 5              |
| `--json`                                                                    | Machine-readable JSON output                                                                                                          | -              |

### Reading the Delegation Graph (`delegation graph`)

`show agent` answers "who can this agent reach?" for one agent. `delegation graph` answers it for every agent at once: it prints the graph the Delegation Graph window draws (see [Agent Delegation](./agent-delegation#the-delegation-graph)), so you can see the shape of a team without opening the app. It reads the stored agents and needs no running app.

```bash
# Every agent
maestro-cli delegation graph

# One group, and the agents outside it that an edge joins to it
maestro-cli delegation graph --group <group-id>

# The graph model, for a script
maestro-cli delegation graph --json
```

| Flag               | Description                                                              |
| ------------------ | ------------------------------------------------------------------------ |
| `-g, --group <id>` | Only one agent group, and the agents outside it that an edge joins to it |
| `--json`           | Output the graph model (nodes and edges) as JSON                         |

With `--json`, each edge also has a `traffic` object: the `consults` and `delegations` that went along it in the last `trafficWindowDays` (30) days. These are the counts the Delegation Graph draws as the width of an arrow.

The listing has one block per agent:

```
DELEGATION GRAPH  All agents
  3 agents, 2 edges, 1 mutual pair, 1 with no peers

  Employee (4c1e...)
    -> Manager (9f2a...)  Consult only [explicit] (mutual)
    reached by: Manager

  Loner (77b0...)
    no peers in either direction

  Manager (9f2a...)
    -> Employee (4c1e...)  Consult + Delegate [explicit] (mutual) - Owns the backend
    reached by: Employee
```

- A `->` line is one edge: the agent above it may consult the named agent, delegate to it, or both. The word in brackets is where the edge comes from: `explicit` (a row in the agent's Peers tab), `group` (its **Peers in my group** grant), or `worktree` (its **Worktree family** grant).
- An edge has one direction. The edge back, when there is one, is a separate line under the other agent, and it can carry different access. `(mutual)` marks an edge whose reverse also exists.
- `reached by:` names the agents that have an edge to this one. `no peers in either direction` marks an agent that reaches nobody and that nobody reaches.
- With `--group`, an agent outside the group is listed when an edge joins it to the group, and it is marked `[outside the group]`. Only its edges to and from the group are listed. `--group` takes the group's id or a unique prefix of it, the same as `open delegation-graph --group`.

`--json` prints `scope`, `group`, `stats`, `nodes` and `edges`. A node has `sessionId`, `name`, `groupId` and `scope` (`in-scope` or `spill`). An edge has `sourceId`, `targetId`, `read` (consult), `write` (delegate), `source`, and `description` when the row has a note.

The verb only reads. To change an edge, use `update-agent <source> --peer <target>:<r|w|rw|none>` or `--remove-peer <target>` (see [Creating, Updating, and Removing Agents](#creating-updating-and-removing-agents)). To see the canvas, use `maestro-cli open delegation-graph`.

### Auditing What Could Add to an Agent's Prompt (`agent footprint`)

`agent footprint` reports where an agent's prompt could be getting weight, from what Maestro can see on this machine. It reads files and writes nothing, it needs no running app, and it is run when you ask: no timer or scan keeps it up to date. It keeps two kinds of finding apart, because neither one shows what a provider actually loaded.

```bash
# One agent
maestro-cli agent footprint <agent-id>

# The agent this command runs under
maestro-cli agent footprint

# Measure the sessions of the last 30 days instead of 7
maestro-cli agent footprint <agent-id> --days 30

# Every component with its path and size, for a script
maestro-cli agent footprint <agent-id> --json
```

| Flag         | Description                                                     |
| ------------ | --------------------------------------------------------------- |
| `--days <n>` | Days of sessions the measured part covers, 1 to 90 (default: 7) |
| `--json`     | Output as JSON (for scripting)                                  |

The report has five parts:

- **Maestro-added text.** Maestro's system prompt, the agent's New Session Message and its Nudge Message, each sized as configured now and on its own, with how often it is added (each spawn, the first message of a new session, every message). Delivery and window are `unknown` on every line. A prompt rebuilt today or a setting saved today is not a record of what an earlier launch carried: the setting may have changed since, a resumed session does not get the first-message text again, and Maestro keeps no record of what it sent. The three are never added together, because they arrive at different times.
- **Inventory on disk.** The instruction files (`CLAUDE.md`, `AGENTS.md`, `.claude/CLAUDE.md`), skills, memory and MCP servers it found, totalled by kind. A size is what the file would cost if a provider loaded all of it, estimated from the file size at about 4 bytes a token. Whether a provider loads it is `unknown`. An MCP server's tool definitions are not in `.mcp.json`, so a server has no size.
- **Candidate overhead.** The largest inventory components (1,000 estimated tokens or more, at most ten), each with its path, where it was found and its activation. A candidate is a place to look, not a finding.
- **Unknown.** What the report could not establish, in plain sentences: components with no record of being loaded, files it could not read, limits it hit, and the parts of the provider's own prompt it never measures.

- **Measured start context.** For a local Claude Code agent, what its recent sessions really loaded, read from the transcripts Claude Code keeps. It gives the median start size (the provider's count), the share of the cost that sending and re-reading it took at list prices, the average size of each source, and the skills, subagent types and MCP servers that were offered and never called. Part sizes are estimates, at the characters a token those same sessions show. **Not itemised** is what the parts do not explain: built-in tool definitions, which a transcript does not record, and estimate error. Forks and continued conversations are left out, because their first request holds the earlier conversation. An item is called unused only when at least five sessions were offered it. It reads at most the 60 newest transcripts, and other providers and SSH agents answer with the reason they are not measured. In `--json` this is `startContext`.

Nothing in the report is counted as compression savings. `--json` carries `accounting.countsAsSavings: false`, and the figures never reach the token proxy counters or the Models tab. The JSON has `subject`, `configured.contributions`, `inventory` (`components`, `byKind`, `estimatedTokens`), `candidates`, `unknowns` and `accounting`. A record that something was loaded or delivered would carry `boundTo`, the launch or session it is about; the verb finds none today, so none is shown.

It reads only these places: the agent's project root (the instruction files, `.mcp.json`, and one folder per skill under `.claude/skills`, `.agents/skills`, `.codex/skills` and `.grok/skills`), the agent's provider account folder (the same instruction file names and `skills/`), and the memory store of that agent, found the way the Memory Viewer finds it (a worktree agent uses its main checkout's store). Only `.mcp.json` is opened, to list its server names; secrets in it are never printed. It does not read instruction files in parent folders or subfolders, `CLAUDE.local.md`, user-level MCP servers, or any other project's memory. For an agent on an SSH remote it reads no file, because the paths belong to the remote host.

### Local Models (`models`)

`models` is the command-line form of **Settings > Models**: the Library, the engines, the model server, the endpoints you run, which model each housekeeping task uses, tier defaults, and the token proxy. Each verb reaches the same main-process function as its button, so a download started here is the download the Library shows. The concepts are in [Local Models](/local-models); this section is the verb map.

| To do this                                      | Run                                                                                                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| See which models are installed                  | `models list [--kind text-gen\|embedding\|classifier\|stt\|tts\|wake-word] [--fit]`                                                                          |
| Download, pause, cancel, verify, or drop one    | `models install <id>`, `models pause <id>`, `models cancel <id>`, `models verify <id>`, `models remove <id> [--force]`                                       |
| Resume a paused download                        | `models install <id>` (there is no separate resume verb)                                                                                                     |
| Open the Models tab on one panel                | `open settings --tab models --sub-tab overview\|library\|library/<section>\|sources\|system-one\|system-two\|gateway`                                        |
| Add a GGUF model from Hugging Face              | `models add-hf <repo> <file> [--dry-run]`, `models remove-hf <id>`                                                                                           |
| Install or update an engine                     | `models runtimes list`, `models runtimes install onnx\|llama`                                                                                                |
| Point a task at a model                         | `models assign <task> off\|agent-model\|housekeeping-model\|system-one\|local:<id>\|endpoint:<endpoint>:<model>`                                             |
| Show or set the Model Map                       | `models map [agent\|housekeeping <provider[:<agent>[:<model>]]\|local:<id>\|endpoint:<endpoint>:<model>>]`                                                   |
| List, add, remove or reorder the Refusal models | `models refusal list`, `models refusal add <model> [--at <n>]`, `models refusal remove <n\|model>`, `models refusal move <n\|model> <n>`                     |
| Choose what a task does with no answer          | `s1 set fail-policy <task> open\|closed\|default`                                                                                                            |
| Set the language a speech model dictates in     | `models assign dictation local:<id>?language=de`                                                                                                             |
| See what each task runs on, and if it can       | `models tasks`, `models status [<task>]`                                                                                                                     |
| Run a task now                                  | `models run <task> --input "<text>"`, `models run git-drafts --cwd <repo>`, `models run dictation --audio <wav>`                                             |
| Score a text for prompt injection               | `models screen --input "<text>"`, `models screen --file <path>`, or a pipe (`--model <id>`, `--threshold <n>`, `--json`)                                     |
| See and drive the model server                  | `models server status\|start\|stop\|key`, `models server set --bind local\|network --max-models <n> --rotate-key --start-on-launch on\|off --build <choice>` |
| Share models between your own computers         | `models pool status`, `models pool set --share on\|off --hold-on-battery on\|off`, `models pool add\|remove <ssh-host>`                                      |
| Use a model server you run                      | `models endpoints list\|add\|update\|remove\|models\|test\|detect`                                                                                           |
| Read the model server log                       | `models server status` prints the path, then `open-file <path>`                                                                                              |
| Point Maestro at VoiceStudio                    | `settings set acappella.voiceStudio.baseUrl\|engine\|seed <value>` (no verb checks the connection)                                                           |
| Set tier defaults per harness                   | `models tiers list\|options\|suggest\|set\|reset`                                                                                                            |
| See what the token proxy did                    | `models proxy status`, `models proxy block <hash> [--original\|--compressed] [--lines <start:end>]`                                                          |
| Inspect or prune the compression cache          | `models proxy cache`, `models proxy cache prune [--older-than <duration>]`                                                                                   |
| Set the proxy default for every agent           | `settings set defaultTokenProxyMode off\|passthrough\|compress\|compress-early` (agents that follow it move; overrides keep theirs)                          |
| See what the other models did (Usage Dashboard) | `stats models [--range day\|week\|month\|quarter\|year\|all] [--json]` (see [What the Other Models Did](#what-the-other-models-did-stats-models))            |
| Check the semantic index                        | `models index`                                                                                                                                               |
| See what the semantic index holds               | `models index storage`                                                                                                                                       |
| List the indexed sources                        | `models index browse --source history`                                                                                                                       |
| Clear the semantic index                        | `models index clear`                                                                                                                                         |
| Index Cue runs for Semantic search              | `settings set semanticIndexCue true\|false`                                                                                                                  |
| Search past work by meaning                     | `search "<query>" --semantic` (see [Searching Past Work](#searching-past-work-search))                                                                       |
| Change where model files come from              | `models config show`, `models config set download-base <url\|default>`                                                                                       |

```bash
# What is installed, and what will fit on this computer
maestro-cli models list --kind text-gen --fit

# Download one and wait until it is verified and usable
maestro-cli models install <model-id>

# Give a housekeeping task to a local model, then check it and run it
maestro-cli models assign tab-naming local:<model-id>
maestro-cli models status tab-naming
maestro-cli models run tab-naming --input "Name this tab: fix the login redirect"

# Start the Maestro model server and read its key and address
maestro-cli models server start
maestro-cli models server status --json

# Let your plugged-in desktop run local models for this laptop (sharing must be on there)
maestro-cli models pool add <ssh-host>
maestro-cli models pool status

# Use an Ollama you already run
maestro-cli models endpoints add --kind ollama
maestro-cli models endpoints models <endpoint>
maestro-cli models assign model-routing endpoint:<endpoint>:<model>
```

Notes:

- **Nothing starts itself.** `models server start` and `models install` are the only ways these verbs spend disk, memory or bandwidth, and each waits until the work is done.
- **A missing target is refused by name.** A task whose model is not installed or whose endpoint is off fails with the reason; it is never moved to another model. `models status` says what to do about it.
- **Exit codes.** `models run` exits `6` when the task is switched off or follows a Model Map slot on a provider agent (nothing will answer, so do not retry) and `7` when the task ran and could not answer (unavailable, cancelled, no changes). `1` is a usage or refused-write failure.
- **Screening a text.** `models screen` scores a text for prompt injection with the classifiers on this computer, whatever the Prompt-injection screen task is set to. It exits `0` for clean and `1` for flagged. Any other code means there is no score: `7` could not score, `8` no classifier installed, `3` the app is not running, `2` bad usage. A script that stops on every code except `0` fails closed.
- **Which verbs need the app.** Reads and writes of the settings file (`models assign`, `models tasks`, `models endpoints list|add|update|remove`, `models tiers list|set|reset`, `models config`) work with Maestro closed, and the watcher reloads the running app. Anything that downloads, starts, or probes needs the app and exits `3` without it.
- **Endpoints.** `models endpoints remove` removes at once, even when a task is assigned to the endpoint; the card names those tasks and asks first. `models endpoints test` tests a saved endpoint only; there is no verb for testing the form before you save it. `detect` and `test` run on the computer running Maestro. See [Endpoints](/local-models#endpoints) and [Model server](/local-models#model-server).
- **Dictation.** `models run dictation --audio <file.wav>` transcribes a 16-bit PCM WAV file (at most 512 MB) with the same [Dictation](/local-models#dictation) assignment the microphone uses, and prints the transcript. `--audio` is refused for every other task, and it cannot be combined with `--input`, `--system`, `--max-tokens`, `--cwd` or `--base`. Dictating live from the microphone has no verb.
- **Housekeeping tasks.** `models assign <task> agent-model` (or `housekeeping-model`) only points a task at a slot of the [Model Map](/local-models#model-map); `models map` sets what the slot runs on. Some tasks have their own verbs: `tab suggest-cleanup` (Tab cleanup suggestions), `cue gate` and `cue schedule --gate` (Cue gate), `cue screen` (Prompt-injection screen), `computer-history config --digest-source` (Computer History digests), and `--allow-secrets` on `gist create`, `support-package`, `feedback submit` and `feedback subscribe` (Secret screen). See [The tasks](/local-models#the-tasks).
- **Agents.** Point one agent at a model with `update-agent --model-source`, `--tier`, `--background-requests` and `--proxy-mode` (see [Creating, Updating, and Removing Agents](#creating-updating-and-removing-agents)), and test the target with `agent test-run-on <agent-id>`.

### System One (`s1`)

`s1` asks typed questions about a text and returns calibrated judgments, and it configures the engine that answers them. The concepts, the engines and the budget are in [System One](/local-models#system-one). Every verb needs the desktop app except `s1 guide` and `s1 examples`, which work with Maestro closed. System One is not an Encore Feature.

| To do this                           | Run                                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Ask a yes or no question             | `s1 yes "<question>" --state "<text>"`, which exits `0` for yes and `1` for no                                                       |
| Pick one option, or rate on a rubric | `s1 pick "<question>" "a=desc,b=desc"`, `s1 rate "<question>" "low,mid,high"`                                                        |
| Ask several questions of one text    | `s1 ask --noul <id> "<question>" --choice <id> "<question>" <option>...`                                                             |
| Rank or filter many candidates       | `s1 rank --query "<query>" --candidates-file <file>`                                                                                 |
| Ask the same of every row of a file  | `s1 batch --input <file> --noul <id> "<question>"`                                                                                   |
| Know the price before a job          | `s1 cost --state-file <file> --questions <n>`                                                                                        |
| Read the playbook and recipes        | `s1 guide [<topic>]`, `s1 examples [<name>]`                                                                                         |
| See and change the engine            | `s1 status`, `s1 set engine\|timeout\|fail-policy\|keep-inputs\|agents\|budget`, `s1 key set\|clear`, `s1 test`                      |
| Let agents ask, and cap their spend  | `s1 set agents on\|off`, `s1 set budget [<usd>] [--per-agent <usd\|none>]`                                                           |
| Keep one agent off System One        | `update-agent <agent-id> --system-one off` (`on` follows the global switch again)                                                    |
| Keep a group's new agents off it     | `update-group-settings <group-id> --system-one off`                                                                                  |
| See what it decided and what it cost | `s1 ledger [--task <task>] [--outcome <outcome>] [--text <text>] [--since 2h] [--limit <n>]`, `s1 usage [--agent <id>] [--since 7d]` |
| Dry-run or correct the model router  | `s1 route "<prompt>" [--agent <id>] [--correct <tier>]`                                                                              |

```bash
# A calibrated gut check in a shell condition
if maestro-cli s1 yes "Does this diff change a public API?" --state-file change.diff; then
  echo "needs review"
fi

# Set the engine, store its key (read from standard input, never an argument), and prove it works
maestro-cli s1 set engine openjev --url https://jev.example.com
pbpaste | maestro-cli s1 key set --engine openjev
maestro-cli s1 test

# What did agents spend today?
maestro-cli s1 usage --since 1d
```

`s1 status` and `s1 test` exit non-zero when the engine cannot answer as set up. `s1 route` exits `6` when the router is off and `7` when it gave no decision, the same split `models run` uses. The asking verbs (`yes`, `pick`, `rate`, `ask`, `rank`, `batch`) exit `0` for yes or a confident answer, `1` for no, uncertain, or an answer under `--min-confidence`, `2` for a wrong command line, `3` to `5` when the desktop app is not running, too old, or not answering, `6` when System One is off or today's budget is spent, and `7` when the engine gave no answer or a `rank` or `batch` is incomplete. `s1 key set` reads the key from standard input only, and no verb prints a stored key.

### What the Other Models Did (`stats models`)

`stats models` is the Usage Dashboard's **Models** tab as data: what every model other than a provider's own did, by source and by task, plus the agents on a model source, System One and what the token proxy saved. It has no side effects.

```bash
maestro-cli stats models --range week
maestro-cli stats models --range month --json
maestro-cli open usage-dashboard --tab models
```

`--range` takes `day`, `week`, `month`, `quarter`, `year` or `all`, as `stats` does, and defaults to `week`. `--range` and `--json` may be written before or after `models`. `stats` itself prints the rest of the dashboard.

The text output starts with a headline (requests, tokens in and out, the share that ran on this machine, errors), then the sections **Sources**, **Tasks**, **Agents (model source turns)**, **System One** and **Token proxy**. Every section after **Sources** is left out when it holds nothing. The System One section notes `decisions are kept 30 days` when the range reaches further back than that, and when Auto turns ran it ends with an `Auto routing` line that splits them into low, medium and high. A range in which nothing ran is not a failure: it prints "Nothing ran in this range." and points at `maestro-cli models status`, which shows what is set up to run on another model. `--json` prints the whole record the tab draws: `range`, `since`, `totals`, `sources`, `byTask`, `byAgent`, `systemOne` and `proxy`.

The desktop app must be running. A range that is not one of the six exits `2` with `Invalid range "<range>". Must be one of: day, week, month, quarter, year, all`. The app not running, an older build, or no answer exits `3` to `5`, and a read that fails exits `1` with `Model usage could not be read`. Like every `stats` verb, it belongs to the **Usage & Stats** Encore Feature: while that is off the verb is hidden from `--help` and refuses with "Usage & Stats is turned off. Turn it on in Settings > Plugins, or run: maestro-cli encore enable usage-stats" (`--json` code `USAGE_STATS_DISABLED`).

### Searching Past Work (`search`)

`search` on its own searches every agent's messages and tab names: see [Search](/search#from-the-command-line). With `--source` or `--semantic` it looks through past work instead: History entries, Director's Notes and tab transcripts. `--source` alone matches exact text; `--semantic` matches by meaning, which needs the `semantic-search` task assigned to an embedding model (`maestro-cli models assign semantic-search <source>`; `models index` shows the index state).

```bash
maestro-cli search "retry backoff" --source history
maestro-cli search "how we handled rate limits" --semantic --agent <agent-id> --limit 10
```

Text matching ignores case, lists the newest first, and needs no model; a search by meaning lists the best match first. The desktop app must be running. `--source` takes `history`, `notes` or `transcripts` (repeatable, or comma-separated). `--agent` takes one id, id prefix, or exact name. `--limit` defaults to 20 and is capped at 100. The flags of the message search (`--regex`, `--case-sensitive`, `--filter`, `--exclude`, `--in`, `--since`, `--until`) are refused here. A query is cut at 1,000 characters. The command exits 0 when the search ran, even with no results, and 1 when it could not. Under `--json` the output is `{ "success": true, "query", "status", "mode", "hits", "durationMs" }`. A hit has `sourceType`, `sourceId`, `agentId`, `agentName`, `title`, `snippet`, `timestamp`, and `score` (semantic) or `matchCount` (text). `--semantic` never falls back to text matching: when the task is off or cannot run it says so and exits non-zero. What is indexed, the **Semantic index** card, and the search boxes in the app are in [Semantic search](/local-models#semantic-search).

### Moving Agents and Groups Between Windows (`window`)

The CLI half of the Left Bar's **Move to Window** menus. `move-agent` carries one agent with its worktrees; `move-group` carries every agent in a group (and its subgroups when Groups+ nesting is on), gathering a group that is split across windows into one. The primary window answers through the same code path as a click, so the same rule applies: a move that would leave the main window with no agents is refused.

```bash
# See which windows exist and what each holds
maestro-cli window list

# Pull a whole group out into a new window
maestro-cli window move-group <group-id> --to new

# Bring an agent back to the main window, or into window 2 / a named window
maestro-cli window move-agent <agent-id> --to main
maestro-cli window move-agent <agent-id> --to 2
maestro-cli window move-agent <agent-id> --to "Research"
```

`--to` takes `new`, `main`, a window number (as shown by `window list` and the Left Bar badge), a window id, or a custom window name. Agent and group IDs accept the usual partial-ID resolution. Moving onto the window that already holds everything succeeds and moves nothing.

| Flag            | Description                                            | Default |
| --------------- | ------------------------------------------------------ | ------- |
| `--to <window>` | Destination (required for `move-agent` / `move-group`) | -       |
| `--json`        | Machine-readable JSON output                           | -       |

### Creating Worktree Agents

Branch a new agent off an existing parent agent into its own git worktree, without an Auto Run playbook. This mirrors the desktop "create worktree" flow: the parent agent must already exist in the running app, the desktop creates the worktree on disk and a child session linked to the parent, then hands back the new agent's ID.

```bash
# Create a worktree agent off a parent, on a new branch
maestro-cli create-worktree -a <parent-agent-id> -b feature/new-thing

# Base the new branch on a specific ref when it does not yet exist
maestro-cli create-worktree -a <parent-agent-id> -b feature/new-thing --base-branch rc

# Create the worktree and immediately dispatch an initial prompt to it
maestro-cli create-worktree -a <parent-agent-id> -b feature/new-thing -m "Start on the API layer"
```

The worktree is created in the parent agent's configured Worktree Directory (`show agent <id> --json` reports it as `worktreeBasePath`), so it appears in the Left Bar like one made from the desktop. This is the only supported way for an agent to create a worktree: a bare `git worktree add` produces a checkout the desktop never learns about.

The optional `--message` is delivered to the new agent as a plain prompt (not an Auto Run loop) on the same connection, addressed by the ID the desktop just returned. Both `--agent` and `--branch` support the usual partial-ID resolution.

| Flag                   | Description                                                                   | Default          |
| ---------------------- | ----------------------------------------------------------------------------- | ---------------- |
| `-a, --agent <id>`     | Parent agent ID the worktree branches from (required)                         | -                |
| `-b, --branch <name>`  | Branch name for the worktree, created if it does not exist (required)         | -                |
| `--base-branch <name>` | Ref the new branch is based on when it does not yet exist (e.g. `rc`, `main`) | parent repo HEAD |
| `-m, --message <text>` | Optional initial prompt dispatched to the new agent after creation            | -                |
| `--background`         | Create the agent without selecting it in the Left Bar                         | -                |
| `--focus`              | Select the new worktree agent after creating it (default)                     | -                |
| `--json`               | Machine-readable JSON output                                                  | -                |

### Driving the Workspace (Focus, Mode, Tabs)

Steer the desktop UI itself: focus an agent, flip an agent between AI and terminal mode, and manage an agent's AI tabs. These mirror clicking around the app and require the desktop app to be running.

```bash
# Focus (select) an agent in the Left Bar; optionally focus a specific tab
maestro-cli focus-agent <agent-id>
maestro-cli focus-agent <agent-id> --tab <tab-id>
maestro-cli focus-agent <agent-id> --tab "Release Notes"   # a tab by its name

# Switch an agent between AI chat and terminal mode
maestro-cli switch-mode <agent-id> ai
maestro-cli switch-mode <agent-id> terminal

# Open a new tab for an agent (optionally seed an AI tab with a prompt)
maestro-cli tab new -a <agent-id>
maestro-cli tab new -a <agent-id> --prompt "Start reviewing the API layer"

# Create the tab without taking the view from whoever is working
maestro-cli tab new -a <agent-id> --background

# Close, rename, star, or unstar a tab. The owning agent is resolved from the
# tab ID automatically, so you only need the tab ID (exact or a unique prefix).
maestro-cli tab close <tab-id>
maestro-cli tab rename <tab-id> "Docs"
maestro-cli tab star <tab-id>
maestro-cli tab unstar <tab-id>

# Flag a tab for the human with the unread dot, or clear it
maestro-cli tab unread <tab-id>
maestro-cli tab read <tab-id>

# Turn the tab's History synopsis on or off
maestro-cli tab save-to-history <tab-id> false

# Per-tab settings - the same switches as the composer chips. "active" means
# the tab on screen; add -a <agent-id> to say whose.
maestro-cli tab show active                     # read them all back
maestro-cli tab thinking <tab-id> sticky        # off | on | sticky | cycle
maestro-cli tab read-only <tab-id> true         # plan mode: no file writes
maestro-cli tab model <tab-id> opus             # "inherit" clears the override
maestro-cli tab model <tab-id> auto             # the model router picks each turn
maestro-cli tab effort <tab-id> high            # "inherit" clears the override
maestro-cli tab cyber-access <tab-id> off       # Codex Daybreak: off | daybreak_blue | daybreak_red | inherit
maestro-cli tab enter-to-send <tab-id> false    # "inherit" = global setting

# Move a tab in the tab bar (0-based index, or "first" / "last")
maestro-cli tab move <tab-id> first
maestro-cli tab move <tab-id> 2

# Reopen a closed tab, as Cmd+Shift+T does. "tab closed" lists the stack,
# newest first; reopen takes the newest, or one entry by --index or --tab.
maestro-cli tab closed -a <agent-id>
maestro-cli tab closed --all                          # every agent's stack, grouped by agent
maestro-cli tab reopen -a <agent-id>
maestro-cli tab reopen -a <agent-id> --index 2
maestro-cli tab reopen -a <agent-id> --tab <closed-tab-id> --background

# Ask the Tab cleanup model which tabs to close, snooze, or wake (read-only;
# prints the verb that applies each suggestion)
maestro-cli tab suggest-cleanup

# Pinned messages of an AI tab (default: the active tab; --tab names another).
maestro-cli tab pins                                  # list, in transcript order
maestro-cli tab pins add --last agent                 # pin the newest agent reply
maestro-cli tab pins add <message-id> --tab <tab-id>  # pin one message
maestro-cli tab pins rename <pin-id> Key decision     # no label restores the title
maestro-cli tab pins remove <pin-id>
maestro-cli tab pins show                             # open the pin panel (moves the view)

# Steps the model declined in a reply (default: the active tab). `ask` sends what
# `preview` shows to a Refusal model.
maestro-cli tab refusals                              # list, oldest first
maestro-cli tab refusals preview [step-id]            # default: the newest open step
maestro-cli tab refusals ask [step-id]
maestro-cli tab refusals ask <step-id> --if-latest --note "Text me the result"
                                                      # a yes from outside the app: sends nothing when
                                                      # the tab has a newer message than the step
maestro-cli tab refusals dismiss [step-id]

# The tab menu's Context items. Each acts on the active tab unless you name one,
# and prints the tab it produced. Merge and transfer move the transcript verbatim.
maestro-cli tab compact -a <agent-id>                         # summarize into a new tab
maestro-cli tab merge <tab-id> --into <agent-id> [--target-tab <tab-id>]
maestro-cli tab merge <tab-id> --into <agent-id> --new-agent   # both tabs into a new agent
maestro-cli tab transfer <tab-id> --to <agent-id> --background
maestro-cli tab continuity <tab-id>                           # read only: what a continuation must keep

# Reload a tab from its provider session after turns that ran outside Maestro
maestro-cli tab refresh <tab-id> -a <agent-id>

# Pin an agent to the Bookmarks section at the top of the Left Bar
maestro-cli bookmark <agent-id>
maestro-cli unbookmark <agent-id>
```

`tab refresh` is the CLI half of Refresh Session from Disk (Native Workbench only). It reports whether the transcript changed and how many messages it read, or why nothing was reloaded, for example a busy tab. It raises no toast.

`tab reopen` prints the restored tab's new ID; without `-a` it acts on the agent selected in the desktop, and an empty stack or a bad `--index` / `--tab` exits 1 with a message. The closed-tab stack is kept across restarts, capped at 25 entries per agent.

`tab suggest-cleanup` is the CLI half of **Tab Cleanup Suggestions** (see [The tasks](/local-models#the-tasks)). It reads tabs across every agent, changes none, and never suggests a tab that is busy, starred, or holding an unsent draft. Each suggestion comes with the `tab close`, `snooze tab`, or `snooze wake` command that applies it. An empty list exits 0; a task that is off, a model that cannot answer, or an unusable reply exits 1 with the reason. It needs the desktop app.

### Message Pins

`tab pins` is the CLI half of the pin button on a message and the pin panel (see [Pinned Messages](./general-usage#pinned-messages)). Every verb answers with the tab's pins after it ran, so `--json` output is enough to verify a change. Only user messages and agent replies can be pinned. `add` takes any transcript entry ID (exact or a unique prefix; a later chunk of a streamed reply pins the whole reply) or `--last user|agent`, and pinning a message twice reports `alreadyPinned` instead of failing. A pin listed as `loaded: false` points at a message older than what the tab has read back. `remove` and `rename` take a pin ID (exact or a unique prefix). `show` selects the agent and the tab, then opens the panel; it refuses a tab with no pins.

`tab compact` prints the compacted tab's ID and how much smaller its context is; it refuses a tab too small to compact. `tab merge` sends into the target agent's active tab unless `--target-tab` names another (another tab of the same agent works too); with `--background` the context waits on that tab and sends when it is next opened, which the output says. With `--new-agent`, both tabs are combined into a new agent and stay as they were: the command prints the new agent's ID and its tab's ID, the agent runs with the source agent's provider, settings, and directory, in the stricter of the two tabs' permission modes, and it gets both conversations with the first message you send it. Maestro switches to it unless you pass `--background`. An agent on a paired host without SSH enabled cannot be the source of a new agent, and neither can one that cannot run in that permission mode. If the new agent cannot be saved, the command fails and names the agent and tab it created. `tab transfer` prints the new tab's ID in the target agent; a busy target queues the context behind its running turn. A compaction can take minutes, so the CLI waits up to 10 minutes; if any of the three runs out of time it exits 5 and says the operation may still be running, rather than reporting a failure.

`tab continuity` is the read-only counterpart. It prints what a continuation of the tab must keep (the user's own constraints, pending work, verified results and unresolved failures, each with the transcript entry it came from) and what could not be established. It starts no turn, compacts nothing and writes nothing, so it takes no `--background` flag, and it is its own request: an older desktop refuses it instead of compacting. An earlier synopsis from History is shown only when it provably belongs to that tab (same agent, provider session and tab, or a matching native owner record); `--json` reports how many entries were kept out, and why. A tab with no entries gets an empty preview that says so, and a consult tab or a document chat is refused. The output is plain text, not Markdown: its excerpts are model text, so do not render it as Markdown where you show it. The text ends with a **Signals** section: calls the tab repeated with nothing between that could change the outcome (the same call failing three or more times, the same file read returning the same text), readiness readings (activity, edits since the last passing check, open failures, position since the last compaction, the provider's context fill) and the routing a continuation is configured with (settings, not a launch). They are observations with their uncertainty, never scores or savings, and nothing acts on them. `--json` carries them as `signals`. The app shows the same text: **Context: Preview Continuity** in the AI tab menu, the tiled pane menu and the Command Palette opens it in a read-only window.

`tab new`, `tab reopen`, `tab compact`, `tab merge`, `tab transfer`, and `switch-mode` take `--background` / `--focus`; see [Who Moves the View](#who-moves-the-view---background----focus). `switch-mode --background` refuses when the target is the agent already on screen, since the mode change _is_ the view change there, and tells you to re-run with `--focus` if you meant it anyway.

Find tab IDs with `maestro-cli session list`. `tab new` returns the new tab's ID (printed, or in the JSON payload with `--json`). Every verb that takes a `<tab-id>` also accepts the literal `active`, which resolves to the tab the agent currently has selected - `-a <agent-id>` says whose, and without it the CLI uses the agent the desktop has focused.

An agent running inside Maestro gets its **own** tab ID in its system prompt (the `Tab ID` line under Session Information, from the `{{TAB_ID}}` variable), so you can just tell it "close this tab" or "rename this tab to Docs" and it will act on the right one. Every other entry in `session list` is a different live conversation, so agents are instructed never to guess a tab ID from that list.

Bookmark, unread, star, and save-to-history are explicit set operations rather than toggles, so re-running a script lands on the same state either way. `tab thinking` is the one exception, and only in its `cycle` form, which advances one step the way clicking the chip does. Read the current values back with `maestro-cli tab show <tab-id>`, `maestro-cli show agent <id> --json` (field `bookmarked`), or `maestro-cli session list --json` (fields `starred`, `thinking`, `readOnly`, `model`, `effort`, `cyberAccessProgram`, `saveToHistory`, `enterToSend`, `active`).

`model`, `effort`, `cyber-access`, and `enter-to-send` are per-tab overrides: `inherit` clears the override so the tab follows the agent's model/effort or the global `enterToSendAI` setting again. That is not the same as `false` - `tab enter-to-send <tab-id> false` pins the tab to Cmd+Enter even when the global default is Enter. Agent-wide defaults still live on `maestro-cli update-agent <id> --model/--effort`. `bookmark` also has a flag form, `maestro-cli update-agent <id> --bookmark true`, for when you are already changing other agent settings in the same call.

`tab cyber-access` is the Codex Daybreak switch from the model menu, for one tab. `off` (or `standard`) runs the tab without Daybreak, and `inherit` follows the agent's Cyber Access setting again, then `daybreak = true` in its `config.toml`. Not every model supports Daybreak: `maestro-cli show agent <id> --json` lists each model of the account under `codexModels` with a `daybreak` flag. Unlike the menu, `tab model` never changes Daybreak for you. Both verbs print a warning (`codexModelWarning` in `--json`) when Codex would refuse the resulting pair.

### Draft Messages (`drafts`)

`drafts` is the CLI half of the Draft Messages review (see [Draft Messages review](./general-usage#draft-messages-review)): the unsent text, staged images and Design Mode picks in AI tab composers.

```bash
maestro-cli drafts list --json                    # every draft, agent by agent (--agent <id> for one)
maestro-cli drafts edit <tab-id> "new text"       # replace the text; images and picks stay
maestro-cli drafts send <tab-id> [<tab-id>...]    # send to their own tabs, queued behind any work
maestro-cli drafts send --all --agent <id>        # every draft of one agent
maestro-cli drafts delete <tab-id>                # discard text, staged images and picks
```

A tab id can be a unique prefix. Drafts in shell or AI-command mode (`!`) are never listed or sent. The desktop app must be running.

### Stopping a Running Turn (`interrupt`)

Stop a turn another agent cannot get out of, the same as clicking the red Stop pill. It requires the desktop app to be running.

```bash
# Stop every busy tab of an agent (what the Stop pill does)
maestro-cli interrupt <agent-id>

# Stop one tab only: an exact tab ID, a unique prefix, or "active"
maestro-cli interrupt <agent-id> --tab <tab-id>
maestro-cli interrupt <agent-id> --tab active

# Machine-readable result
maestro-cli interrupt <agent-id> --json
```

The stop goes through the same code as the desktop: it signals the tab's own process, cancels a pending auto-retry, context compaction, hand-off, or consult for that scope, and settles the tab to idle. With no `--tab`, every busy tab of the agent stops; `--tab` leaves the agent's other tabs running.

The verb is safe to re-run. When nothing is running it prints `Nothing to stop` and exits 0 (`wasBusy: false` in JSON). A failed stop exits 1, and a desktop that never answered exits 5. The JSON payload is `{ success, agentId, tabId, wasBusy, interrupted, stoppedTabIds, exited }`. `exited: true` means the stopped processes are gone, so `maestro-cli tab show <tab-id>` (the `State` row) and `maestro-cli session list --json` (field `state`) already read idle; when it is `false`, the CLI prints the `tab show` command to check again.

An agent cannot interrupt itself from inside its own turn: the verb refuses the caller's own agent, or `--tab` naming the caller's own tab. A sibling tab of the same agent is allowed.

### Clearing an Agent's Errors (`clear-error`)

Clear the error on every tab of an agent, the same as right-clicking it in the Left Bar and choosing **Clear Error**. It requires the desktop app to be running.

```bash
maestro-cli clear-error <agent-id>
maestro-cli clear-error <agent-id> --json
```

The verb is safe to re-run. With nothing to clear it exits 0 (`cleared: false` in JSON). The JSON payload is `{ success, agentId, cleared, tabIds }`. Messages that waited behind the error are sent. An Auto Run paused on an error stays paused: use `maestro-cli resume-auto-run`, `skip-auto-run`, or `abort-auto-run`.

### Live Mode (`live`)

Read or switch Live mode, the On/Off switch of the Remote Control window (`maestro-cli open remote-control`) that opens the web interface to other devices on the network, and Remote Control, the Cloudflare tunnel that opens it to the internet. It requires the desktop app to be running. See [Remote Control](./remote-control) for what the web interface can do and what [stays in the desktop app](./remote-control#what-stays-in-the-desktop-app).

```bash
# On or off, the web interface URL, and Remote Control
maestro-cli live status
maestro-cli live status --json

# Turn it on or off (each answers with the resulting status)
maestro-cli live on
maestro-cli live off --json

# Live mode and Remote Control in one step
maestro-cli live on --tunnel

# Remote Control alone (Live mode must already be on)
maestro-cli live tunnel on
maestro-cli live tunnel off

# Someone has your link: new access token, and everyone is disconnected
maestro-cli live disconnect-all

# Also serve HTTPS on your network, with a self-signed certificate
maestro-cli live https                                           # show the address and the certificate
maestro-cli live https on
maestro-cli live https on --port 9443
maestro-cli live https off

# Keep one remote URL for free, with no account: the stable link through runmaestro.ai
maestro-cli live stable-link                                     # show it, and where it forwards
maestro-cli live stable-link on
maestro-cli live stable-link rotate                              # new link; the old one stops working
maestro-cli live stable-link off

# Keep one remote URL: run your own Cloudflare tunnel instead of a quick tunnel
maestro-cli live tunnel-config                                   # show the saved tunnel
maestro-cli live tunnel-config --hostname maestro.example.com --token-file ~/maestro-tunnel.token
maestro-cli live tunnel-config --hostname maestro.example.com --name maestro
maestro-cli live tunnel-config --clear                           # back to quick tunnels
```

`live on` and `live off` run the same main-process switch as the one in Remote Control, so every open window follows. They are explicit set verbs, safe to re-run: when Live is already in the requested state nothing restarts, the access token stays the same, and the command prints `Live mode was already on` (`changed: false` in JSON). `live off` also stops Remote Control (the tunnel), as the pill does; `live on` starts it only with `--tunnel`. A `live on` that does start the server gives the web interface a new URL token unless Persistent Web Link is on in the LIVE panel, which also keeps the port and brings Live back on after a restart.

Remote Control needs `cloudflared` on your PATH (macOS: `brew install cloudflared`), and refuses while Live is off, because the only server running then is the local one `maestro-cli` itself talks to. It does not restart the server, so `live tunnel on` simply waits for the tunnel (up to 45 seconds) and prints its public URL. The Remote Control window follows whatever the CLI does.

`live https` is the same setting as **HTTPS** in Remote Control (see [HTTPS on Your Network](./remote-control#https-on-your-network)). It adds a second address beside the HTTP one, so nothing restarts and the CLI stays connected. The choice stays on this machine; while Live is off it is saved and starts with Live. A port in use exits 1 with the reason. The JSON payload is `{ success, https: { enabled, port, url, fingerprint, certificatePath, error? } }`; `live status --json` carries `https` too.

A quick tunnel gets a new `*.trycloudflare.com` address each start. `live stable-link on` gives it one fixed link through runmaestro.ai, the same setting as setting **Address** to **Stable Link** in Remote Control (see [A Stable Link](./remote-control#a-stable-link-free-no-account)). `off` and `rotate` first make runmaestro.ai forget the old link, and fail if it cannot be reached. The JSON payload is `{ success, stableLink: { url, slug, blocker, lastPublish } | null }`; `live status --json` carries `stableLink` too.

`live tunnel-config` makes Remote Control run your own tunnel on a fixed hostname instead, the same setting as setting **Address** to **Your Domain** in Remote Control (see [A Fixed Remote Address](./remote-control#a-fixed-remote-address-your-own-domain)). Pass `--hostname` with exactly one of `--token`, `--token-file`, or `--name`; prefer `--token-file`, since a token on the command line lands in shell history. The setting stays on this machine and never syncs. A running tunnel moves onto the new setting at once. With no options the verb prints the saved tunnel; `live status` shows it too. The token is never printed: the JSON payload is `{ success, namedTunnel: { hostname, kind, name, service } | null, tunnel? }`, where `service` is the local address the hostname must point at in Cloudflare (null while Live is off) and `tunnel` is the restarted tunnel's result.

Switching Live replaces the server the CLI talks to, so the desktop answers first and then switches. The CLI reconnects and polls `live status` until the switch finishes (up to 20 seconds), then prints the result. A failed switch exits 1 with the desktop's error, which `live status` also shows as `Last error` until the next success. The JSON payload is `{ success, changed, live, url, remoteControl, remoteControlUrl, remoteControlError?, revision, lastError? }`; `live status --json` has the same fields without `changed`.

> [!WARNING]
> `live on` opens the web interface to every device that can reach this machine on the network, with no confirmation, the same as the switch in Remote Control. Anyone holding the URL (it carries the access token) can drive your agents.

### Listing Resources

```bash
# List all groups
maestro-cli list groups

# List all agents
maestro-cli list agents
maestro-cli list agents -g <group-id>
maestro-cli list agents --group <group-id>
maestro-cli list agents --visible-only   # skip agents in a hidden group
maestro-cli list agents --hidden-only    # only agents in a hidden group

# What each agent is for (its peer description), printed under it
maestro-cli list agents -d

# Leave out agents in hidden groups
maestro-cli list agents --visible-only

# Only the agents this shell's agent may reach, with the access label
maestro-cli list agents --reachable -d
maestro-cli list agents --reachable --from <agent-id> --json

# Federation: the agents on one peer, or local agents plus every peer
maestro-cli list agents --peer build-box
maestro-cli list agents --all-peers --json

# Show agent details (history, usage stats, cost). For a hosted agent these come from its
# host; `historySource` is `local`, with `hostError`, when the host did not answer
maestro-cli show agent <agent-id>

# List all playbooks (or filter by agent)
maestro-cli list playbooks
maestro-cli list playbooks -a <agent-id>
maestro-cli list playbooks --agent <agent-id>

# Show playbook details
maestro-cli show playbook <playbook-id>
```

### Checking Which Provider CLIs Are Detected (`list providers`)

`list providers` reports the provider CLIs Maestro detects, the same list the New Agent dialog shows: whether each was found, where, its version and readiness when known, and any error. Detection runs in the desktop, so the app must be running.

```bash
# Every provider, from the app's detection cache
maestro-cli list providers

# Detect again past the cache, like the refresh beside a provider in New Agent
maestro-cli list providers --recheck

# One provider: after installing its CLI, check that Maestro now finds it
maestro-cli list providers codex --recheck

# On an SSH remote instead of this machine
maestro-cli list providers --ssh-remote <remote-id-or-name>

# For scripts: one JSON object with a row per provider
maestro-cli list providers codex --recheck --json
```

`--recheck` clears the detection cache before it looks, so a CLI installed after Maestro started is found. The app keeps what it found, so the next New Agent detection uses it; a dialog that is already open keeps its list until you refresh it there. When a named provider is still missing, the output says why: the binary it looked for, the lookup command, its result, and the PATH it searched, plus the `install-command` to run. In `--json` that is the `debugInfo` object. It is `null` unless a provider is named with `--recheck`; for a named provider that was found it is still there, with `available: true`, and no explanation is printed, and each row in `providers` carries `id`, `name`, `binaryName`, `available`, `path`, `customPath`, `status`, `version`, and `error`. The command exits 0 whether or not a provider is found; read `available` to check.

### Running Playbooks

```bash
# Run a playbook
maestro-cli playbook <playbook-id>

# Dry run (shows what would be executed)
maestro-cli playbook <playbook-id> --dry-run

# Run without writing to history
maestro-cli playbook <playbook-id> --no-history

# Wait for agent if busy, with verbose output
maestro-cli playbook <playbook-id> --wait --verbose

# Debug mode for troubleshooting
maestro-cli playbook <playbook-id> --debug

# Run this playbook on a different model than the agent's default
maestro-cli playbook <playbook-id> --model opus --effort high

# Clean orphaned playbooks (for deleted sessions)
maestro-cli clean playbooks
maestro-cli clean playbooks --dry-run

# Clean when you deleted every agent on purpose (the agent list is empty)
maestro-cli clean playbooks --force
```

`clean playbooks` removes nothing when it cannot trust the agent list, because a wrong list makes every playbook look orphaned and a removed file does not come back. It stops, prints why, and exits 1 in two cases:

- **No agents found.** Every playbook would look orphaned. This is also what a wrong data folder looks like (check `MAESTRO_USER_DATA`). `--force` overrides this check when you really deleted every agent.
- **The Storage Location is not in use.** Settings > General names a custom Storage Location whose folder is missing (an unmounted drive, a renamed folder) or refused. `maestro-cli` then reads the agent list from the default data folder, which is empty or out of date, so playbooks of live agents would look orphaned. `--force` does not override this check. Restore the folder, or choose **Use Default** in Settings > General > Storage Location, then run the command again.

`--dry-run` runs the same checks, so a preview never lists playbooks the real run would refuse to remove.

### Goal-Driven Auto Run

Spec-Driven runs (the `playbook` command above) work through a checklist of documents. Goal-Driven runs instead pursue a single free-text objective: each iteration spawns a fresh agent that makes one increment of progress, reports how far along it is, and exits, repeating until the goal is reached, a deadlock is declared, the iteration limit is hit, or progress stalls.

```bash
# Run until the goal is reached or a deadlock is detected (infinite iterations)
maestro-cli goal-run <agent-id> "Migrate the settings store from Redux to Zustand and keep all tests green"

# Make Maestro check the agent's claim: only exit code 0 completes the run
maestro-cli goal-run <agent-id> "Fix the failing auth tests" --verify "npm run lint && npm test"

# Try that command first. It should fail, because the work is not done yet
maestro-cli goal-verify <agent-id> "npm run lint && npm test"

# Describe what "done" looks like (guides the agent; Maestro does not enforce it)
maestro-cli goal-run <agent-id> "Simplify the settings docs" \
  --exit-criteria "Done when every setting has one short paragraph and an example"

# Cap the number of iterations
maestro-cli goal-run <agent-id> "Refactor the auth module" --max-iterations 10

# Keep going for three days whatever the agent reports (no iteration cap)
maestro-cli goal-run <agent-id> "Harden the parser against malformed input" --persist 3d

# Machine-parseable JSON lines for scripting / CI
maestro-cli goal-run <agent-id> "Fix all lint errors" --json

# Show the full prompt sent to the agent each iteration
maestro-cli goal-run <agent-id> "Tidy the codebase" --verbose

# Run without writing history entries
maestro-cli goal-run <agent-id> "Quick experiment" --no-history

# Pursue the goal on a different model than the agent's default
maestro-cli goal-run <agent-id> "Port the parser to the new API" --model opus --effort high

# Run it INSIDE the desktop app, where you can watch it, instead of headlessly
maestro-cli goal-run <agent-id> "Migrate the settings store" --visible

# Same, but queue behind whatever the agent is doing rather than failing
maestro-cli goal-run <agent-id> "Migrate the settings store" --visible --wait --json
```

| Option                   | Description                                                                                        | Default       |
| ------------------------ | -------------------------------------------------------------------------------------------------- | ------------- |
| `--exit-criteria <text>` | What "done" looks like and when to declare a deadlock (guides the agent; not enforced)             | _(none)_      |
| `--verify <command>`     | Command Maestro runs when the agent says it is done; only exit code 0 completes the run            | _(none)_      |
| `--max-iterations <n>`   | Cap the number of iterations                                                                       | Infinite      |
| `--persist <window>`     | Keep the run going whatever the agent reports: `6h`, `12h`, `18h`, or `1d`-`7d` (no iteration cap) | Off           |
| `--no-history`           | Do not write history entries                                                                       | Writes        |
| `--json`                 | Output as JSON lines (for scripting)                                                               | Human text    |
| `--verbose`              | Show the full prompt sent to the agent on each iteration                                           | Off           |
| `--visible`              | Run inside the desktop app as a visible Auto Run instead of headlessly                             | Headless      |
| `--wait`                 | With `--visible`, wait for a busy agent instead of failing (requires `--visible`)                  | Fail if busy  |
| `--model <model>`        | Model to use for this run only, overriding the agent's configured default                          | Agent default |
| `--effort <effort>`      | Reasoning effort for this run only, overriding the agent's configured default                      | Agent default |

**Exit criteria guide the agent. The verify command is what Maestro enforces.** Without `--verify`, the run ends when the agent says it is done. With it, Maestro runs the command in the agent's working directory (on the remote host for an SSH agent) each time the agent claims completion. A nonzero exit, a timeout (30 minutes), or a command that cannot start rejects the claim, and the next iteration gets the command, how it failed, and the end of its output. The same failure twice in a row stops the run with the exit reason `verification-failed`. Chain checks with `&&`; the command must be a single line.

**With `--persist`,** a check never ends the run while the window is open. Maestro still runs the command on every completion claim, and the next iteration gets the result: a failure as what to fix, a pass as a base to harden. The same failure twice in a row does not stop the run either. When the window closes, the last check decides: a pass ends the run as `completed`, a failure as `persisted`. If no iteration ever claimed completion, nothing was checked and the run ends as `persisted`. A check that is running when the window closes finishes first (it is bounded by the 30-minute timeout), and its result counts. **Stop** and Ctrl+C still end a running check at once. With `--verify`, a `persisted` run exits `1`, because no check passed at the end. Its `goal_complete` event still says `success: true`, because the run did what the window asked. A script must read the exit code or `exitReason`, not `success`; `exitDetail` says whether the last check failed or nothing was checked.

`goal-verify <agent-id> <command>` runs a command the same way without starting a run. It exits 0 whenever the check was made, pass or fail; with `--json` it prints one `goal_verify_test` line, and `passed` holds the answer. For a hosted agent it runs on the agent's host, in the agent's directory there.

The run writes an immediate "started" history entry (recording the goal, exit criteria, and verify command), one entry per iteration, one per check, and a final summary with the stop reason and final progress. Goal-Driven runs honor the same per-agent SSH remote and model/effort/args overrides as `playbook`, and refuse to start if the agent is already busy in the desktop app or another CLI instance.

**Exit codes:** with `--verify`, a script or CI job can trust the exit code alone. It answers "did the check pass?", while `success` in the `goal_complete` event answers "did the run do what it was asked?", so the two differ for a `persisted` run: trust the exit code. Without it, every ending the run reaches on its own exits `0`, so read `exitReason` in the `goal_complete` event.

| How the run ended                                                                    | With `--verify` | Without `--verify` |
| ------------------------------------------------------------------------------------ | --------------- | ------------------ |
| Completed (with `--verify`, the check passed)                                        | `0`             | `0`                |
| Verification failed                                                                  | `1`             | Does not occur     |
| Persisted: the `--persist` window closed and the last check failed, or none was made | `1`             | `0`                |
| Deadlock, stalled, iteration limit, or the safety limit on an infinite run           | `1`             | `0`                |
| Stopped with Ctrl+C                                                                  | `130`           | `130`              |
| Could not start (unknown agent, busy agent, bad option), or broke off with an error  | `1`             | `1`                |

`--visible` only starts the run in the desktop app, so there the exit code reports the launch, not how the run ended, with or without `--verify`: `0` when the run started, `3` when Maestro is not running, and `1` when it refused the run or did not answer.

**JSON event stream:** `goal_start`, `goal_iteration_start`, `goal_iteration_complete` (carries `progress`, `rationale`, `complete`, `deadlock`), and `goal_complete` (carries `success`, `exitReason`, `exitDetail`, `finalProgress`, `iterations`). With `--verify`, each completion claim adds `goal_verify_start` (carries `iteration`, `command`) and `goal_verify_complete` (carries `iteration`, `command`, `passed`, `status`, `exitCode`, `durationMs`, `output`). `status` is `passed`, `failed`, `timeout`, or `spawn-error`.

#### Visible runs (`--visible`)

By default `goal-run` is **headless**: the CLI spawns the agent itself, so the
run is real but only observable through the CLI stream and history entries. It
never appears in the agent's Auto Run surface.

`--visible` hands the run to the **running desktop app** instead. It then
behaves exactly like a run started from the Auto Run modal's **Go** button:
it shows up in the Auto Run panel, `maestro-cli stop-auto-run -a <agent-id>`
stops it, and `maestro-cli session list` reports it. The CLI returns as soon as
the desktop confirms the run has started rather than streaming iterations, and
prints a `maestro://session/<agent-id>/tab/<tab-id>` deep link that reopens it.

Use it when an orchestrating agent needs to launch a worker the user can watch;
use the headless default for CI and scripting.

`--visible` **fails closed**. If the desktop app is not reachable it reports
`MAESTRO_NOT_RUNNING` and exits `3` rather than quietly running headlessly, because a silent
fallback is invisible in exactly the surface you were pointing at. Other stable
failure codes: `AGENT_BUSY` (the agent already has an Auto Run going - pass
`--wait` to queue instead), `AUTO_RUN_DISABLED`, `SESSION_NOT_FOUND`,
`LAUNCH_TIMEOUT`, `UNSUPPORTED_COMMAND` (the desktop app is an older build
than the CLI - rebuild and restart it), and `VERIFY_UNSUPPORTED` (that older
build ignores `--verify`, so the CLI tries to stop the run it started; if that fails, the error gives the command to stop it).

With `--json`, a successful launch emits a single `visible_launch` event:

```json
{
	"type": "visible_launch",
	"ok": true,
	"mode": "goal",
	"visible": true,
	"agentId": "agent-123",
	"sessionId": "agent-123",
	"tabId": "tab-9",
	"status": "running",
	"uri": "maestro://session/agent-123/tab/tab-9"
}
```

Goal-Driven Auto Runs attach to the **agent**, not to a tab, so there is no
`--new-tab` / `--tab`: the run surfaces on whichever AI tab is active, and that
is the tab the returned deep link addresses.

### Running Documents Without a Playbook (`run-doc`)

`run-doc` runs one or more Auto Run `.md` documents directly, without saving a playbook first. Like `playbook`, it runs **headlessly** - it spawns the target agent itself and streams events, so it works whether or not the Maestro desktop window is open. This is the reliable way to execute a document an agent just wrote.

```bash
# Run a single document on an agent (by ID or name)
maestro-cli run-doc plans/frontend-plan.md --agent "Frontend"

# The path may be relative to the agent's Auto Run folder, relative to the
# current directory, or absolute. Multiple documents run in sequence.
maestro-cli run-doc plan-a.md plan-b.md --agent <agent-id>

# Wait for the agent if it is busy, loop until all tasks are done
maestro-cli run-doc plans/migrate.md --agent <agent-id> --wait --loop

# JSON output for scripting; skip history writes
maestro-cli run-doc plans/spec.md --agent <agent-id> --json --no-history

# Run this document on a different model than the agent's default
maestro-cli run-doc plans/spec.md --agent <agent-id> --model opus --effort high
```

`run-doc` accepts the same execution flags as `playbook` (`--dry-run`, `--no-history`, `--json`, `--debug`, `--verbose`, `--no-synopsis`, `--wait`, `--model`, `--effort`, `--ignore-model-hints`) plus `--prompt`, `--loop`, `--max-loops`, and `--reset-on-completion`. When no `--prompt` is given it uses the default Auto Run prompt.

#### Per-run model override

All four Auto Run entry points - `playbook`, `run-doc`, `goal-run`, and
`auto-run` - accept `--model <model>` and `--effort <effort>`. Both are
**run-scoped**: they apply to every agent spawn the run makes (including the
per-task synopsis and goal-handoff spawns) and take precedence over the agent's
configured model, but nothing is written back to the agent. When the run ends,
the agent is exactly as it was.

`auto-run`, `goal-run`, and `cue schedule --auto-run` also take `--model-source

<source id>:<model>`, which runs this run on a model a Local Models source serves
(Ollama, LM Studio, the Maestro model server) in place of the agent's own model
source, and `--model-source provider`, which runs an agent that normally runs on a
source on its provider's own models for this run (`--model` names which one).
`--model-source-context <tokens>` sets the window; without it the run uses what the
source reports, or the agent's own window when it names the agent's own source
and model. A source that is not configured is refused before anything starts.
A document's tier marker still decides its own tasks. These are the choices the
Auto Run window's **Model for this run** picker offers.

```bash
maestro-cli auto-run doc1.md --agent <agent-id> --launch --model-source <source-id>:deepseek-v4.1-flash:cloud
maestro-cli goal-run <agent-id> "Ship the migration" --model-source provider --model gpt-6.1-terra
```

`playbook`, `run-doc`, and `auto-run` also take `--ignore-model-hints`. It skips
every `MAESTRO:MODEL` marker in the run's documents, so each task runs at
`--model` / `--effort` (or the agent's configured default when those are
omitted) instead of the tier the document asked for. `goal-run` has no
documents, so it has no such flag.

```bash
maestro-cli playbook <playbook-id> --model opus
maestro-cli playbook <playbook-id> --model opus --ignore-model-hints
maestro-cli run-doc plans/spec.md --agent <agent-id> --model opus
maestro-cli goal-run <agent-id> "Ship the migration" --model opus --effort high
maestro-cli auto-run doc1.md --agent <agent-id> --launch --model opus
```

Notes:

- Omitting the flags keeps the existing behavior exactly: the run uses the
  agent's configured model and effort.
- Valid values are provider-specific (for example `sonnet` / `opus` for Claude
  Code). The CLI passes the value through rather than validating it against the
  provider's model list.
- `--effort` only does something on providers that expose a reasoning-effort
  setting; it is ignored elsewhere.
- The headless commands (`playbook`, `run-doc`, `goal-run`) print a
  `Model: <value> (this run only)` line in human-readable (non-`--json`) output
  so you can confirm which model the run used. JSONL output is unchanged.
  `auto-run` hands the run to the desktop app, so confirm that one in the
  desktop UI instead.
- The desktop Auto Run launch modal has the same two pickers, both defaulting to
  "Use agent default". See [Auto Run](autorun-playbooks.md).

> **`playbook` vs `run-doc` vs `auto-run --launch`:** use `playbook <id>` for a saved playbook and `run-doc <docs>` for raw documents - both run headlessly with no desktop dependency. `auto-run --launch` instead hands the run to the running desktop app (needed only when you want the run to appear and be controlled in the desktop UI).

> **Hosted agents:** `playbook`, `run-doc`, and `goal-run` without `--visible` run the agent from this process, so they refuse an agent that is [hosted](federation.md) (error code `AGENT_HOSTED`) and print the `auto-run --launch` or `goal-run --visible` command that runs it on its host.

> **`--agent` accepts a name:** the `-a, --agent` flag on these commands resolves an agent by ID (full or partial) **or** by display name. This lets a group-chat participant target itself with `--agent "<its name>"`.

### Prompt Customization

The CLI uses the same core system prompts as the desktop app. When you customize prompts via Settings → **Maestro Prompts**, those customizations are stored in `core-prompts-customizations.json` in the Maestro data directory and are automatically picked up by the CLI during playbook runs.

The prompts most relevant to CLI playbook execution are:

| Prompt ID               | Controls                                      |
| ----------------------- | --------------------------------------------- |
| `autorun-default`       | Default Auto Run task execution behavior      |
| `autorun-synopsis`      | Synopsis generation after task completion     |
| `commit-command`        | `/commit` command behavior                    |
| `maestro-system-prompt` | Maestro system context injected into sessions |
| `context-grooming`      | Context grooming during transfers             |

To customize these prompts, either use the desktop app's **Maestro Prompts** tab or edit the JSON file directly:

```text
# macOS
~/Library/Application Support/Maestro/core-prompts-customizations.json

# Linux
~/.config/Maestro/core-prompts-customizations.json

# Windows
%APPDATA%\Maestro\core-prompts-customizations.json
```

The file format is:

```json
{
	"prompts": {
		"autorun-default": {
			"content": "Your customized prompt content...",
			"isModified": true,
			"modifiedAt": "2026-04-11T..."
		}
	}
}
```

### Reading Prompts (`prompts list` / `prompts get`)

The CLI exposes Maestro's prompt registry directly so other agents can self-fetch reference material on demand. Parent prompts can use the `{{REF:name}}` directive (see [Prompt Customization → Include Directives](/prompt-customization#include-directives)) to expand into a one-line pointer; the agent then runs `prompts get` to retrieve the full content.

```bash
# List every available prompt id with description and category
maestro-cli prompts list

# JSON output for scripting
maestro-cli prompts list --json

# Print a specific prompt's content (honors user customizations)
maestro-cli prompts get _maestro-cli
maestro-cli prompts get autorun-default

# Include metadata in the response
maestro-cli prompts get _maestro-cue --json
```

`prompts get` returns the same content the desktop app would deliver, so customizations made via Settings → **Maestro Prompts** are reflected immediately. Bundled include fragments use a leading underscore in their id (e.g., `_maestro-cli`, `_history-format`); standalone prompts do not.

### Managing Settings

View and modify any Maestro configuration setting directly from the CLI. Changes take effect immediately in the running desktop app - no restart required.

```bash
# List all settings with current values
maestro-cli settings list

# List with descriptions (great for understanding what each setting does)
maestro-cli settings list -v

# Filter by category
maestro-cli settings list -c appearance
maestro-cli settings list -c shell -v

# Show only setting keys
maestro-cli settings list --keys-only

# Get a specific setting
maestro-cli settings get fontSize
maestro-cli settings get activeThemeId

# Get nested settings with dot-notation
maestro-cli settings get encoreFeatures.directorNotes

# Get with full details (type, default, description)
maestro-cli settings get fontSize -v

# Set a setting (type is auto-detected)
maestro-cli settings set fontSize 16
maestro-cli settings set audioFeedbackEnabled true
maestro-cli settings set activeThemeId monokai
maestro-cli settings set defaultShowThinking on

# Set complex values with explicit JSON
maestro-cli settings set localIgnorePatterns --raw '["node_modules",".git","dist"]'

# Reset a setting to its default value
maestro-cli settings reset fontSize
```

| Flag                    | Description                                             | Commands      |
| ----------------------- | ------------------------------------------------------- | ------------- |
| `-v, --verbose`         | Show descriptions for each setting                      | `list`, `get` |
| `--keys-only`           | Show only setting key names                             | `list`        |
| `--defaults`            | Show default values alongside current values            | `list`        |
| `-c, --category <name>` | Filter by category (appearance, shell, editor, etc.)    | `list`        |
| `--show-secrets`        | Show sensitive values like API keys (masked by default) | `list`        |
| `--raw <json>`          | Pass an explicit JSON value                             | `set`         |
| `--json`                | Machine-readable JSON output                            | all           |

**Categories:** appearance, editor, shell, notifications, updates, logging, web, ssh, file-indexing, context, document-graph, stats, accessibility, integrations, onboarding, advanced, internal.

<Tip>
Use `maestro-cli settings list -v` from inside an AI agent conversation to give the agent full context about every available setting and what it controls.
</Tip>

**A Cappella settings** live under one `acappella` key, and `settings` checks them against the same bounds the Voice panels use. A path nothing reads is refused with the list of known paths, a value out of range or of the wrong type is refused by name, `get` of a field you never set returns its default, and `reset` puts it back. After a write the running app re-syncs the wake word and the voice hotkeys, so the change applies without a restart.

```bash
maestro-cli settings get acappella.ui.listenMode
maestro-cli settings set acappella.controls.idleTimeoutMs 120000
maestro-cli settings set acappella.controls.wakePhrase "hey scout"
maestro-cli settings reset acappella.voice.volume
```

Use the [`voice`](#voice) verbs for anything that has one: `voice providers set` and `voice volume` also tell a running session, which a bare settings write cannot. The TURN credential reads back masked, as a stored key does in `settings list`.

### Theme and Encore Features

Ergonomic, validated wrappers over the underlying settings, for the customizations users most often ask for by voice. Unlike `settings set` (which writes the settings file), these route through the running desktop app, so the change applies live. The app must be running.

```bash
# Switch the active theme by ID or display name (case-insensitive)
maestro-cli set-theme tokyo-night
maestro-cli set-theme "Catppuccin Mocha"

# See every available theme
maestro-cli set-theme --list

# Set how much light the app chrome catches (Settings -> Themes -> Surface Gloss)
maestro-cli gloss strong

# See the current level and what each one does
maestro-cli gloss
maestro-cli gloss --list

# List Encore (experimental) features and whether each is enabled
maestro-cli encore list

# Enable or disable an Encore feature
maestro-cli encore enable symphony
maestro-cli encore disable maestroCue
```

Encore feature IDs: `directorNotes`, `usageStats`, `symphony`, `maestroCue`, `pianola`, `computerHistory`, `quickChat`, `aCappella` (the voice interface), `webLogin` (a login for the [web interface](./remote-control#requiring-a-login)), and on macOS `maestroRun`. Friendly aliases are accepted (for example `cue` for `maestroCue`, `quick-chat` for `quickChat`, `voice` for `aCappella`). Group Chat is a core feature with no Encore flag, so `group-chat` is not an alias for `symphony`. Enabling `aCappella` opens nothing and downloads nothing: it only makes the voice surfaces available. The [`voice`](#voice) verbs are always listed; a verb that needs voice refuses while it is off and names the fix.

`autopilot`, `auto-pilot`, and `pilot` remain aliases for enabling Pianola. They do not grant automatic repair permission. `encore list --json` includes `pianola.mode` (`disabled`, `supervision`, or `automatic_repairs`), the saved `autoFixEnabled` permission, and `automaticMergeAvailable: false`.

Automatic repairs are a separate opt-in in **Settings > Plugins > Pianola > Settings > Automatic repairs**, or via `maestro-cli settings set pianolaAutoFixEnabled true`. The setting defaults to `false` and is re-read before repair actions. Set it to `false` to revoke permission. Repair dispatches remain bounded; repair workers can change files within their existing access. Enabling repairs does not authorize merging. The current merge adapter records `skipped` and never executes a merge.

Legacy hand-edited `encoreFeatures.autopilot` values no longer grant repair permission. Review the separate setting and opt in explicitly if repairs are wanted; no migration silently enables them.

Gloss levels, least to most: `off` (the shipped flat look), `sheen`, `strong`, `max`. Gloss only adds highlights and shadows to the sidebars, headers, tab bar and composer, so it changes no theme color and leaves text exactly as legible. It has no effect on light themes.

### MaestroRun (macOS)

Set up [MaestroRun](./maestro-run), the signed launcher that holds one Full Disk Access grant for your scheduled scripts. Each verb takes the same path as the matching button on the MaestroRun tile in Settings. The app must be running, and the plugin must be on (`maestro-cli encore enable maestroRun`).

```bash
maestro-cli maestro-run status               # installed version, signature, Full Disk Access
maestro-cli maestro-run status --check-latest --json
maestro-cli maestro-run install              # install the newest release for this Mac, or update
maestro-cli maestro-run grant                # open the Full Disk Access list and watch for the switch
maestro-cli maestro-run grant --reveal       # also show MaestroRun.app in Finder
```

`grant` cannot switch the permission on: macOS has no prompt for Full Disk Access, so you flip the switch in System Settings and `status` reports `ready` once you have. These verbs set MaestroRun up. To run a script, use the launcher itself, at the path `status` prints.

### Dataview

These verbs belong to the [Obsidian Compatibility](./dataview) plugin. Run a note's Dataview queries and get the same result File Preview renders. `this` is the note, and the query runs against the index of the vault that holds it, in the running app (local or over SSH). The CLI indexes nothing itself, so the app must be running.

```bash
maestro-cli dataview query "People/Pedram Amini.md"            # every dataview block in the note
maestro-cli dataview query notes/today.md --block 2 --json     # only the 2nd dataview block
maestro-cli dataview eval notes/today.md 'LIST FROM #meeting'  # an ad-hoc query
maestro-cli dataview eval notes/today.md '= this.file.name'    # an inline expression
maestro-cli dataview rendered notes/today.md --json            # when its blocks were last rendered, and if that is current
maestro-cli dataview refresh notes/today.md                    # render every block of the note again in the app
maestro-cli dataview open notes/today.md                       # open the note in the Obsidian app
maestro-cli dataview tasks --due overdue --sort priority      # the vault's tasks, as in the Tasks window
maestro-cli dataview index status                              # every open vault index
maestro-cli dataview index status ~/Vault --json
maestro-cli dataview index rebuild ~/Vault                     # drop the cache and index again
maestro-cli dataview trust ~/Vault                             # run the vault's DataviewJS blocks without asking
maestro-cli dataview untrust ~/Vault                           # ask again before they run
maestro-cli dataview trusted --json                            # the trusted vaults
```

`--block <n>` counts `dataview` fences only, from 1. A note's agent is the agent whose folder holds it; pass `--agent <id>` to choose one, and to name the SSH remote for `index status` and `index rebuild`. Tables fit the terminal width; `--json` prints the full result, with links as objects and dates as ISO strings. A `dataviewjs` block prints `DataviewJS renders in the desktop app only` and exits `2`; a bad `--block` or a note no agent owns also exits `2`, and a query error exits `1`.

`rendered` and `refresh` are the **Dataview** time in File Preview and the button beside it. `refresh` has the app render the note's `dataview`, `tasks`, and `dataviewjs` blocks again, whatever is cached; the note need not be open. A script runs only where the note may already run it. It exits `1` and names each block that did not render.

`open` is **Open in Obsidian** on a file's menu. The note must be on the computer that runs Maestro and inside a vault, and Obsidian must be installed; otherwise it says which of these is missing and exits `1`.

`tasks` lists every task in an agent's vault with the filters of the **Tasks** window (<kbd>Opt</kbd>+<kbd>Cmd</kbd>+<kbd>X</kbd>): `--status open|done|all`, `--due any|overdue|today|week|upcoming|none`, `--search`, `--path`, `--tag`, `--group-by none|file|folder|due`, and `--sort due|priority|path`. The agent is `--agent`, else the agent whose folder holds the current directory. `--print-query` prints the Tasks query as a `tasks` block and runs nothing; `--json` adds each task's `path` and 0-based `line`, so an agent can tick one by editing that line.

`trust`, `untrust`, and `trusted` edit and list the vaults whose `dataviewjs` blocks run without asking, the same list as **Trusted Vaults** in the Obsidian Compatibility settings and **Always trust this vault** on a block. The CLI never runs a script itself. A root is resolved against the current folder (`~` works) and stored without a trailing separator; it must be the vault root as the app names it (the folder that holds `.obsidian/`, or the agent's folder). `untrust` also ends that vault's **Run once** grants.

### Quick Chat

Drive the [Quick Chat](./quick-chat) window, the floating chat summoned by a system-wide hotkey. Each verb takes the same path as the matching button in the window. The app must be running.

```bash
maestro-cli quick-chat toggle                # what the hotkey does: open, focus, or close
maestro-cli quick-chat send "summarize the last commit"
maestro-cli quick-chat send "what broke?" --image shot.png   # attach images, like a paste in the window
maestro-cli quick-chat status --json         # window state, agent, mode, and each message with the tab it went to
maestro-cli quick-chat keep                  # keep the current chat as a visible tab ("keep off" undoes it)
maestro-cli quick-chat pin                   # float the window on top ("pin off" lets it fall behind)
maestro-cli quick-chat thinking on           # show the agent's reasoning until the answer arrives (sticky keeps it, off hides it)
maestro-cli quick-chat tab new               # next message to a new tab; or a tab id from status, or auto
maestro-cli quick-chat reveal [message-id]   # open a message's tab in Maestro (default: the latest)
maestro-cli quick-chat new-tab [message-id]  # send a message to a new tab instead (queued, or wrong tab)
maestro-cli quick-chat font in               # bigger conversation text (out, reset, or a size such as 120%)
maestro-cli quick-chat new                   # start over; hidden tabs an ephemeral chat created are deleted
maestro-cli quick-chat agent <agent-id>      # switch agents (starts a new chat)
maestro-cli quick-chat stop                  # stop replies in progress and withdraw queued messages
maestro-cli quick-chat history               # recent chats, numbered, newest first
maestro-cli quick-chat recall 2              # bring one back: its agent, tab, and messages (number, id, or id prefix)
maestro-cli quick-chat bounds --width 640 --height 520   # resize or move the window (remembered)
```

### Curtains

Close or raise the theatre curtain that comes across every Maestro window, the same as the "Curtains" command in Quick Actions and its shortcut. The curtain is a visual screen, not a lock: agents, Auto Run, and Cue keep running behind it, and anyone at the keyboard can raise it with `Enter`, `Escape`, or a click. Every verb answers with the state after it. The app must be running.

```bash
maestro-cli curtains close           # bring the curtains across every window
maestro-cli curtains open            # raise them
maestro-cli curtains status --json   # { "closed": true, "changedAt": 1765650000000 }
```

### Agent Modals

Show a report or a form in a frame that says an agent made it, and get the answer back. See [Agent Modals](./agent-modals) for what the user sees, and `maestro-cli prompts get _agent-modals` for the content vocabulary and the style guide.

```bash
maestro-cli modal open pick-db --title "Pick a database" --body-file ./form.json --wait --timeout 300
maestro-cli modal open tuner --title "Tune it" --html-file ./tuner.html --data '{"base": 2}'
maestro-cli modal update tuner --data '{"base": 5}'
maestro-cli modal result tuner --json
maestro-cli modal inspect tuner --output ./tuner.png
maestro-cli modal list --recent
maestro-cli modal close tuner
maestro-cli modal reopen tuner
```

Give one kind of content: `--body` / `--body-file` (JSON blocks), `--markdown` / `--markdown-file`, or `--html-file`. `--action id:Label[:tone]` adds a button (up to five). `--background` announces the modal and waits for the user to open it. Without `--wait`, the answer arrives as a message in the calling agent's tab. `modal reopen` brings back one that ended in the last day, and `modal list --recent` lists those. Exit codes: `0` submitted, `1` dismissed or closed, `2` invalid content, `5` `--timeout` passed.

### Custom Theme Palette

`set-theme` only switches between built-in themes. The `theme` command group manages the user-configurable **Custom** theme palette (the same two settings the in-app Custom Theme Builder edits: `customThemeColors` and `customThemeBaseId`). Activate the result with `set-theme custom`.

```bash
# Print the current custom palette and its base theme (reads from disk; works offline)
maestro-cli theme show
maestro-cli theme show --json

# Export the custom theme as portable JSON (stdout, or to a file)
maestro-cli theme export
maestro-cli theme export --file my-theme.json

# Import a theme JSON file, apply it live, and activate it
maestro-cli theme import my-theme.json
maestro-cli theme import my-theme.json --no-activate   # save the palette without switching to it

# Set individual colors (key=value); optionally re-base from a built-in theme first
maestro-cli theme set accent=#ff0000 bgMain=#1a1a1a
maestro-cli theme set --base dracula accent=#ff79c6 --activate
```

Export files are byte-compatible with the in-app Custom Theme Builder, so a palette round-trips between the UI and CLI. `theme show` and `theme export` read the on-disk settings store directly (no running app required); `theme import` and `theme set` apply live through the running desktop app. Imports are validated the same way as the in-app importer: every required color key must be present and every value must be a valid CSS color.

| Command        | Flag                | Description                                                |
| -------------- | ------------------- | ---------------------------------------------------------- |
| `theme show`   | `--json`            | Machine-readable output                                    |
| `theme export` | `-f, --file <path>` | Write the theme JSON to this file instead of stdout        |
| `theme import` | `--no-activate`     | Save the palette without switching to the Custom theme     |
| `theme set`    | `-b, --base <id>`   | Initialize from a built-in theme before applying overrides |
| `theme set`    | `-a, --activate`    | Switch to the Custom theme after applying                  |

### Managing Agent Configuration

Each agent (Claude Code, Codex, OpenCode, Factory Droid) can have its own configuration for custom paths, CLI arguments, environment variables, and model overrides.

<Info>
`settings agent set` writes the per-agent-type configuration store (defaults applied to newly created agents and headless CLI spawns). To change the settings of a specific existing agent shown in the Left Bar - its nudge message, model, env vars, Claude token source, and so on - use [`update-agent`](#creating-updating-and-removing-agents) instead, which writes that agent's live desktop Session.

`settings agent list` and `settings agent get` also accept an agent ID (or a unique prefix) in place of a provider type. They then read that agent's own settings, the same fields `update-agent` writes and `show agent` reports: `codexTransport`, `harnessControlMode`, `tokenSource`, `customModel`, `nudgeMessage`, and so on. `set` and `reset` refuse an agent ID and point you at `update-agent`.
</Info>

```bash
# List all agent configurations
maestro-cli settings agent list

# List config for a specific agent
maestro-cli settings agent list claude-code

# Get a specific agent config value
maestro-cli settings agent get codex model
maestro-cli settings agent get claude-code customPath

# Read one setting of a specific agent (by agent ID)
maestro-cli settings agent get <agent-id> codexTransport

# Set agent config values
maestro-cli settings agent set codex contextWindow 128000
maestro-cli settings agent set claude-code customPath /usr/local/bin/claude
maestro-cli settings agent set codex customEnvVars --raw '{"DEBUG":"true"}'

# Remove an agent config key
maestro-cli settings agent reset codex model
```

| Flag            | Description                           | Commands      |
| --------------- | ------------------------------------- | ------------- |
| `-v, --verbose` | Show descriptions for each config key | `list`, `get` |
| `--raw <json>`  | Pass an explicit JSON value           | `set`         |
| `--json`        | Machine-readable JSON output          | all           |

**Common agent config keys:**

| Key                | Type   | Description                                                                                                                                                                                                                                                                                                           |
| ------------------ | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `customPath`       | string | Custom path to the agent CLI binary                                                                                                                                                                                                                                                                                   |
| `customArgs`       | string | Additional CLI arguments                                                                                                                                                                                                                                                                                              |
| `customEnvVars`    | object | Extra environment variables                                                                                                                                                                                                                                                                                           |
| `model`            | string | Model override (e.g., `gpt-5.3-codex`, `o3`)                                                                                                                                                                                                                                                                          |
| `contextWindow`    | number | Context window size in tokens                                                                                                                                                                                                                                                                                         |
| `reasoningEffort`  | string | Reasoning effort level (`low`, `medium`, `high`)                                                                                                                                                                                                                                                                      |
| `reasoningSummary` | string | Codex only: reasoning shown in Thinking. `auto` (the default), `concise`, `detailed`, `none`, or `inherit` to send no flag (exec turns use the Codex config, app-server turns still request `auto`); a stored empty value means `auto`. Some custom or non-OpenAI providers reject summaries, so set `none` for those |

Codex configuration notices, such as an ignored setting, appear as `Codex warning:`
diagnostics in the desktop transcript even with Thinking off. Headless CLI runs
print them to stderr. These notices do not stop the turn or become part of the
assistant's answer; actual turn failures still use normal error handling.

<Info>
Settings and agent config changes made via the CLI are automatically detected by the running Maestro desktop app. The app watches for file changes and reloads immediately - it's as if you toggled the setting in the Settings modal yourself.
</Info>

### Managing SSH Remotes

Create, list, update, and remove SSH remote configurations. These commands read and write directly to the Maestro settings file - no running desktop app required.

```bash
# List all configured SSH remotes
maestro-cli list ssh-remotes

# Create a new SSH remote
maestro-cli create-ssh-remote "Dev Server" -H 192.168.1.100 -u deploy

# Create with SSH config mode (uses ~/.ssh/config)
maestro-cli create-ssh-remote "Prod" -H prod-host --ssh-config

# Create with all options
maestro-cli create-ssh-remote "Build Server" \
	-H build.example.com \
	-p 2222 \
	-u ci \
	-k ~/.ssh/build_key \
	--env PATH=/usr/local/bin --env NODE_ENV=production \
	--set-default

# Reach a host through a tunnel with extra ssh -o options
maestro-cli create-ssh-remote "Tunnelled box" \
	-H internal.example.com \
	-u deploy \
	--ssh-option 'ProxyCommand=cloudflared access ssh --hostname %h' \
	--ssh-option ConnectTimeout=45

# Update an existing remote (merges by default)
maestro-cli update-ssh-remote <remote-id> --ssh-option ConnectTimeout=60
maestro-cli update-ssh-remote <remote-id> --clear-ssh-options
maestro-cli update-ssh-remote <remote-id> --enabled false

# Remove an SSH remote
maestro-cli remove-ssh-remote <remote-id>
```

`create-ssh-remote` flags:

| Flag                    | Description                                                     | Default |
| ----------------------- | --------------------------------------------------------------- | ------- |
| `-H, --host <host>`     | SSH hostname or IP (required; Host pattern with `--ssh-config`) | -       |
| `-p, --port <port>`     | SSH port                                                        | `22`    |
| `-u, --username <user>` | SSH username                                                    | -       |
| `-k, --key <path>`      | Path to private key file                                        | -       |
| `--env <KEY=VALUE>`     | Remote environment variable (repeatable)                        | -       |
| `--ssh-option <K=V>`    | Extra `ssh -o` option, e.g. `ProxyCommand=...` (repeatable)     | -       |
| `--ssh-config`          | Use `~/.ssh/config` for connection settings                     | -       |
| `--disabled`            | Create in disabled state                                        | -       |
| `--set-default`         | Set as the global default SSH remote                            | -       |
| `--json`                | Machine-readable JSON output                                    | -       |

`update-ssh-remote` takes the same connection flags plus the ones below. `--env`
and `--ssh-option` MERGE into what the remote already has, so a single flag does
not silently drop the rest; pair them with the matching `--clear-*` flag to
replace the set outright. Passing an empty string to `-u` or `-k` clears it.

| Flag                  | Description                                                    | Default |
| --------------------- | -------------------------------------------------------------- | ------- |
| `-n, --name <name>`   | Display name                                                   | -       |
| `--clear-env`         | Drop all remote environment variables before applying `--env`  | -       |
| `--clear-ssh-options` | Drop all extra `ssh -o` options before applying `--ssh-option` | -       |
| `--ssh-config <bool>` | Turn `~/.ssh/config` mode on or off                            | -       |
| `--enabled <bool>`    | Enable or disable this remote                                  | -       |
| `--set-default`       | Set as the global default SSH remote                           | -       |
| `--json`              | Machine-readable JSON output, including `resolvedSshOptions`   | -       |

A command-line `-o` outranks `~/.ssh/config`, so `--ssh-option` is the only way
to change one of Maestro's connection defaults (`ConnectTimeout`, `BatchMode`,
and friends). `list ssh-remotes --json` and `update-ssh-remote --json` both
report `resolvedSshOptions`, the full merged set `ssh` actually receives, which
is what answers "did my `ConnectTimeout` take effect?". See
[SSH Remote Execution](/ssh-remote-execution) for the reserved keys and the
merge rules.

<Info>
SSH remote changes made via the CLI are detected by the running Maestro desktop app through file watching, just like settings changes.
</Info>

## Partial IDs

All commands that accept an agent ID, group ID, or SSH remote ID support partial matching. You only need to type enough characters to uniquely identify the resource:

```bash
# These are equivalent if "a1b2" uniquely matches one agent
maestro-cli send a1b2c3d4-e5f6-7890-abcd-ef1234567890 "hello"
maestro-cli send a1b2 "hello"
```

If the partial ID is ambiguous, the CLI will show all matches.

## JSON Output

By default, commands output human-readable formatted text. Use `--json` for machine-parseable output:

```bash
# Human-readable output (default)
maestro-cli list groups
GROUPS (2)

  🎨  Frontend
      group-abc123
  ⚙️  Backend
      group-def456

# JSON output for scripting
maestro-cli list groups --json
{"type":"group","id":"group-abc123","name":"Frontend","emoji":"🎨","collapsed":false,"timestamp":...}
{"type":"group","id":"group-def456","name":"Backend","emoji":"⚙️","collapsed":false,"timestamp":...}

# Note: list agents outputs a JSON array (not JSONL)
maestro-cli list agents --json
# Each row carries groupName and groupHidden (true when the group, or its parent, is hidden)
[{"id":"agent-abc123","name":"My Agent","toolType":"claude-code","cwd":"/path/to/project","groupId":"group-abc123","groupName":"Frontend","groupHidden":false,"peerDescription":"Owns the design system and the docs site",...}]

# Running a playbook with JSON streams events
maestro-cli playbook <playbook-id> --json
{"type":"start","timestamp":...,"playbook":{...}}
{"type":"document_start","timestamp":...,"document":"tasks.md","taskCount":5}
{"type":"task_start","timestamp":...,"taskIndex":0}
{"type":"task_complete","timestamp":...,"success":true,"summary":"...","elapsedMs":8000,"usageStats":{...}}
{"type":"document_complete","timestamp":...,"document":"tasks.md","tasksCompleted":5}
{"type":"loop_complete","timestamp":...,"iteration":1,"tasksCompleted":5,"elapsedMs":60000}
{"type":"complete","timestamp":...,"success":true,"totalTasksCompleted":5,"totalElapsedMs":60000,"totalCost":0.05}
```

If the run is interrupted (Ctrl+C or SIGTERM), the agent turn in flight is stopped gracefully and the stream ends with a `complete` event carrying `"stopped":true`. The interrupted task is recorded as "interrupted" rather than failed, and the process exits with code `130`. A second Ctrl+C exits immediately. `maestro-cli playbook`, `maestro-cli run-doc` and `maestro-cli goal-run` all behave this way; a goal run ends with `exitReason: "stopped-by-user"`.

```json
{"type":"complete","timestamp":...,"success":false,"totalTasksCompleted":2,"totalElapsedMs":31000,"stopped":true}
```

The `send` command always outputs JSON (no `--json` flag needed; `--json` is accepted and changes nothing, as it is on `dispatch`, `queue` and `gist create`).

Every verb reports a failure in one shape. A person reads `Error: <reason>` on stderr; under `--json` a script reads this on stdout and checks the exit code for the class (see [Global Flags and Exit Codes](#global-flags-and-exit-codes)):

```json
{ "success": false, "error": "Maestro is not running" }
```

### Desktop Integration

Commands for interacting with the running Maestro desktop app. These are especially useful for AI agents to trigger UI updates after creating or modifying files.

#### Open a Maestro Surface (Modal or Dashboard)

Bring up one of Maestro's modals or dashboards in the running app, optionally on a specific tab. This is how an agent answers "where do I see X?" by _showing_ you rather than describing a menu path.

```bash
# Every openable surface, with its tabs and hotkey
maestro-cli open --list

# Open Maestro Cue
maestro-cli open cue

# Deep-link to a tab
maestro-cli open cue --tab scheduled
maestro-cli open settings --tab shortcuts
maestro-cli open usage-dashboard --tab cue

# Deep-link to a tab inside a tab (Settings > Models has five)
maestro-cli open settings --tab models --sub-tab system-one

# Open the Delegation Graph on one group (the group's id, or a unique prefix of it)
maestro-cli open delegation-graph --group <group-id>

# Open Group Settings for one group (the dialog behind group-settings)
maestro-cli open group-settings --group <group-id>

# What a continuation of an agent's open tab would have to keep
maestro-cli open continuity-preview --agent <agent-id>

# Open it on its Lifecycle tab (the Onboarding and Offboarding prompts)
maestro-cli open group-settings --group <group-id> --tab lifecycle

# Open Edit Agent for one agent, on its Peers tab
maestro-cli open agent-settings --agent <agent-id> --tab peers
```

| Flag                  | Description                                                            |
| --------------------- | ---------------------------------------------------------------------- |
| `-t, --tab <tab>`     | Deep-link to a tab within the surface                                  |
| `--sub-tab <sub-tab>` | Deep-link to a tab inside that tab (needs `--tab`)                     |
| `-g, --group <id>`    | Open the surface on one agent group (Delegation Graph, Group Settings) |
| `-a, --agent <id>`    | Open one agent's surface for this agent (Edit Agent)                   |
| `--list`              | List every openable surface, its tabs, sub-tabs, and shortcut          |
| `--json`              | Output as JSON (for scripting)                                         |

Surfaces are addressed by id or alias (`usage`, `stats`, and `dashboard` all reach the Usage Dashboard). A `--tab` or `--sub-tab` value matches either the id (`scheduled`) or the label (`"Scheduled Tasks"`). A renamed tab keeps its old id as an alias: `--tab local-models` still opens Settings > Models. The Models tab has the sub-tabs `overview`, `library`, `sources`, `system-one`, `system-two`, and `gateway`, and each Library section is `library/<section>`: `library/engines`, `library/agents`, `library/housekeeping`, `library/speech`, `library/search`, and `library/custom`. A bare `library` keeps the section you last had open.

`--group` applies to two surfaces. On the Delegation Graph it opens the graph on that group and the agents it reaches instead of on every agent; in the app the same thing is **Delegation Graph** in a group's right-click menu, or a "Delegation Graph: <group>" command in the command palette. On `group-settings` it is required, and opens the **Group Settings** dialog for that group; there is no global hotkey for it, because a chord has no group to act on. Find a group's id with `maestro-cli list groups`. Any other surface refuses `--group` and says so.

`--agent` applies to one surface, `agent-settings` (alias `edit-agent`), where it is required: the **Edit Agent** form belongs to one agent. Its `--tab` values are the form's tabs: `general`, `provider`, `models`, `peers`, and `ssh`. With no `--tab` the form opens on the tab it was last on. In the app the hotkey and the command palette entry open the form for the selected agent, and **Edit Agent** in an agent's right-click menu opens it for any agent. The form only shows the settings: read them with `maestro-cli show agent` and change them with `update-agent`. An agent that does not exist is refused, and so is `--agent` on any other surface.

On success the command also prints how to reach that surface by hand:

```
Opened Maestro Cue (scheduled tab) in Maestro.
You can also reach Maestro Cue yourself: press Alt+Q, or open the command palette and search "Maestro Cue", or click the lightning-bolt icon in the Left Bar footer.
```

That second line is the point: an agent should relay it, so opening a surface for you teaches you the hotkey instead of making you ask again next time.

`Opened` means the surface is on screen: the command waits for it to appear. When it does not appear within a few seconds, the command withdraws the request, prints the reason, and exits 1.

Surfaces behind an Encore Feature that you have switched off (Cue, Symphony, Director's Notes, the Usage Dashboard, the voice surfaces) refuse to open. The app says so in a toast, and the command exits non-zero with the same sentence (turn the feature on with `maestro-cli encore enable <feature>`), so a script does not report an "Opened" that never happened. The setting is never turned back on for you.

#### Open a File

Open a file as a preview tab in the Maestro desktop app. Without `--agent`, a shell inside Maestro (an agent's own turn, or a terminal tab) opens the file in the agent it belongs to, so `maestro-cli open-file ~/.bashrc` typed in a terminal tab lands in that tab's agent. Elsewhere the owning agent is auto-detected by which agent's working directory the file lives in (longest-prefix match, most-recently-active wins on ties), and a path outside every agent's directory is an error. Pass `--agent <id>` to name the agent yourself.

```bash
maestro-cli open-file <file-path> [-a <id>] [--background | --no-switch] [--queue]
```

| Flag               | Description                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| `-a, --agent <id>` | Target agent (defaults to the agent owning this shell or terminal tab, else the file path's owning agent) |
| `--background`     | Open the preview tab without changing anything currently rendered, on any agent                           |
| `--focus`          | Switch to the file after opening it (default)                                                             |
| `--no-switch`      | Don't switch to the target agent, but still activate the tab there                                        |
| `--queue`          | Audio/video only: add to the media player queue and show the player without starting playback             |

A folder has no preview, so `open-file <folder>` reveals it in the agent's Files panel instead: the Right Bar opens on the Files tab, every ancestor and the folder itself expand, and its row is selected. Clicking a folder link in the chat does the same. `--background` and `--no-switch` expand and select without moving the view. A folder outside the agent's file tree cannot be revealed there.

This is also the verb that plays media. A local audio or video file does not become a tab at all: it goes to the [floating media player](/media-player), so `open-file ~/Music/track.mp3 --agent <id>` is how you or an agent starts playback without handing the file to your system's default player. There is no separate `play` command. `--background` has nothing to suppress in that case, since playback is audible either way, and a file on an SSH remote has no stream to play, so it falls back to the ordinary binary-file path.

`--no-switch` and `--background` are different asks, and this is the one command that offers both. `--no-switch` keeps the Left Bar selection where it is but still activates the new tab inside the target agent - so if you were already on that agent, your view still changes. `--background` changes nothing rendered anywhere. Passing both is fine; `--background` is strictly stronger and wins. If `--no-switch` is what you reached for, `--background` is probably what you meant.

Audio and video never open as a tab: they go to the [floating media player](/media-player), and a plain `open-file` starts playing. `--queue` puts the file in the player without pressing play. If nothing is loaded, the file loads paused and the player appears; if something is already loaded, the file lines up behind it and nothing is interrupted. A minimized player comes back either way. It never switches agents, since the player is app-wide. To hand someone a playlist to start themselves, queue each file in order:

```bash
for f in episodes/*.mp3; do maestro-cli open-file "$f" --queue; done
```

`--queue` on a file that is not audio or video is an error.

Pass an `http://` or `https://` URL instead of a path to stream it in the player. This covers progressive MP4 (H.264 video, AAC audio) and plain audio files such as MP3 or M4A. Adaptive and live formats (HLS `.m3u8`, DASH, RTSP, RTMP) are not supported. A URL never becomes a tab and never switches agents; it is filed under `--agent`, or the agent that owns your shell's current directory. `--queue` works the same as for a file:

```bash
maestro-cli open-file https://example.com/clip.mp4 --queue
```

#### Open a Browser Tab

Open a URL as a browser tab in the Maestro desktop app. Accepted inputs:

- `http(s)` URLs. Scheme-less inputs like `localhost:3000` or `example.com:8080` are auto-prefixed with `https://`.
- `file://` URLs to an existing local file, such as a generated report or dashboard.
- A path to an existing local `.html` or `.htm` file: absolute, `~/...`, or `./...` relative to the current directory. It opens as a `file://` URL.

Other schemes (`javascript:`, `mailto:`, `data:`) and network file locations (`file://server/share`, UNC paths) are refused. Local files open only from `maestro-cli`: the web and mobile interfaces cannot open them.

By default this **switches the UI** to the target agent and makes the new tab visible. Pass `--background` to create the tab without moving the user: the active agent is left alone and whatever tab they were looking at stays on screen. Either way the command prints the new tab's ID, which is the handle for `close-browser`.

```bash
# Open in the active agent (switches the UI to it)
maestro-cli open-browser https://docs.runmaestro.ai

# Scheme-less - gets https:// prepended
maestro-cli open-browser localhost:3000

# Target a specific agent
maestro-cli open-browser https://github.com/RunMaestro/Maestro -a <agent-id>

# Background tab - does not switch agents or change the visible tab
maestro-cli open-browser https://example.com/docs --background -a <agent-id>

# A local HTML file, by path or by file:// URL
maestro-cli open-browser ~/Reports/weekly.html --background -a <agent-id>
maestro-cli open-browser file:///Users/me/Reports/weekly.html
```

| Flag               | Description                                                      |
| ------------------ | ---------------------------------------------------------------- |
| `-a, --agent <id>` | Target agent by ID (defaults to the active agent)                |
| `--background`     | Create the tab without focusing it or switching the active agent |
| `--focus`          | Switch to the browser tab after opening it (default)             |

<Note>
	Agents doing research should always pass `--background` and then `close-browser` when finished. A
	foreground tab pulls the window away from whatever the user is doing, potentially mid-keystroke.
</Note>

#### Close a Browser Tab

Close a browser tab by the ID that `open-browser` returned. The owning agent is resolved from the tab ID, so no `--agent` is needed. Exits non-zero if no such tab exists, so cleanup scripts can tell a real close from a no-op.

```bash
maestro-cli close-browser <tab-id>
```

| Flag     | Description                    |
| -------- | ------------------------------ |
| `--json` | Output as JSON (for scripting) |

#### Open a Terminal Tab

Open a fresh terminal tab in the Maestro desktop app. The working directory must resolve inside the target agent's `cwd`; paths outside it are rejected.

```bash
# Open a terminal in the active agent's cwd with the default shell
maestro-cli open-terminal

# Custom cwd, shell, and tab label
maestro-cli open-terminal --cwd ./packages/api --shell bash --name "API tests"

# Start a dev server in a named terminal
maestro-cli open-terminal --name "Dev server" --command "npm run dev"

# Target a specific agent
maestro-cli open-terminal -a <agent-id> --name "Build watch"
```

| Flag               | Description                                                         | Default     |
| ------------------ | ------------------------------------------------------------------- | ----------- |
| `-a, --agent <id>` | Target agent by ID (defaults to the active agent)                   | -           |
| `--cwd <path>`     | Working directory for the terminal (must be inside the agent's cwd) | agent's cwd |
| `--shell <bin>`    | Shell binary to use                                                 | `zsh`       |
| `--name <label>`   | Display name for the tab                                            | -           |
| `--command <cmd>`  | Command to run once the shell is ready                              | -           |
| `--background`     | Create the tab without moving the view (agent and tab stay put)     | -           |
| `--focus`          | Switch to the terminal tab after opening it (default)               | -           |
| `--input-required` | Notify the user that the terminal needs them to type in it          | -           |

`--input-required` is for a terminal opened because a person must type there, such as a `sudo` password prompt. Once the shell starts, Maestro raises a **Terminal needs your input** notification that names the agent and the terminal. The notification does not move the view; clicking it opens that terminal. Pair it with `--background`. For a terminal that is already open, send the same notice with `notify toast "Terminal needs your input" "Your input is needed." --agent <agent-id> --open-terminal <tab-id>`.

`--command` is stored as the tab's startup command, the same field the tab's right-click "Startup Command…" menu writes. The command runs as soon as the shell finishes loading its rc files, and it runs again if the tab is restarted or the app is reopened. That is what you want for `npm run dev`; for a one-shot command that should not come back, close the tab when it finishes, or use `send-terminal` instead.

The command prints the new tab's ID. Keep it: it is the handle for `send-terminal --tab`.

#### Run a Command in an Existing Terminal Tab

`open-terminal` makes a new terminal. `send-terminal` types into one that is already open, which is what you want to drive a shell the user is watching.

```bash
# Run something in the agent's active terminal
maestro-cli send-terminal "npm test"

# Target a terminal by the ID open-terminal printed, or by its tab name
maestro-cli send-terminal --tab <tab-id> "git status"
maestro-cli send-terminal --tab "Dev server" "npm run build"

# Stop whatever is running (Ctrl-C)
maestro-cli send-terminal --tab "Dev server" --control C

# Type the command but leave it unexecuted, so a human can read it first
maestro-cli send-terminal --no-enter "rm -rf ./dist"
```

| Flag                 | Description                                                  | Default                     |
| -------------------- | ------------------------------------------------------------ | --------------------------- |
| `-a, --agent <id>`   | Target agent by ID                                           | active agent                |
| `--tab <id-or-name>` | Terminal tab ID, or its display name                         | the agent's active terminal |
| `--control <letter>` | Send a control character instead of a command (`C` = Ctrl-C) | -                           |
| `--no-enter`         | Type the command without pressing Enter                      | Enter is sent               |

Notes:

- A tab **ID** is matched across every agent, so an ID from `open-terminal` works without `--agent`. A tab **name** is matched only within the target agent, because names collide (three projects can each have a "Dev server").
- With no `--tab`, the agent's active terminal receives the command. If several terminals are open and none is active, the command fails rather than guessing.
- The terminal must have a running shell. A tab that has never been displayed has no shell yet: open it with `open-terminal --command` instead, or select it in the app first.
- Text is typed into the shell verbatim. If something is already half-typed at the prompt, your command lands on the end of it.

#### Read a Terminal Tab's Output

`send-terminal` types into a shell; `read-terminal` reads back what it printed. Without it the terminal is write-only from a script's point of view: `open-terminal --command "npm run dev"` is the right way to run a long-lived process, but nothing could observe whether it came up.

```bash
# Last 200 lines of the agent's active terminal
maestro-cli read-terminal

# Target a specific tab, by ID or by name
maestro-cli read-terminal --tab <tab-id>
maestro-cli read-terminal --tab "Dev server" --tail 50

# Run something, then read what it printed
maestro-cli send-terminal --tab "Dev server" "npm run build" && \
    sleep 5 && maestro-cli read-terminal --tab "Dev server"

# Structured output - `busy` tells you whether the command is still running
maestro-cli read-terminal --tab "Dev server" --json
```

| Flag                 | Description                          | Default                     |
| -------------------- | ------------------------------------ | --------------------------- |
| `-a, --agent <id>`   | Target agent by ID                   | active agent                |
| `--tab <id-or-name>` | Terminal tab ID, or its display name | the agent's active terminal |
| `--tail <n>`         | Return only the last N lines         | 200                         |
| `--json`             | JSON output for scripting            | plain text                  |

`--json` returns `{ tabId, name, cwd, state, busy, totalLines, lines: [...] }`. `busy` is the useful one for automation: it distinguishes "the command finished and this is its final output" from "it is still running and there is more to come". `totalLines` is the size of the buffer before `--tail` truncation, so you can tell a complete read from a partial one.

Notes:

- Output is plain text. The scrollback comes from the terminal emulator, which has already interpreted the escape sequences, so there are no colour codes to strip.
- Reads are bounded on purpose. A `tail -f` tab can hold an enormous buffer, and the default cap keeps it from swamping the caller; reads are capped app-side regardless of `--tail`.
- The tab needs a live buffer. Terminals stay mounted once their agent has been on screen, but a tab belonging to an agent never visited since launch has nothing to read yet - select the agent once, then read.
- Tab resolution matches `send-terminal` exactly: an ID matches across every agent, a name only within the target agent.

#### List Open Terminal Tabs

Terminal tabs live in the desktop app, so this asks the running app rather than reading from disk.

```bash
maestro-cli list terminals              # every agent
maestro-cli list terminals -a <agent-id>
maestro-cli list terminals --json
```

Each row is `state | active-marker | tabId | agent | name | cwd`, with the startup command appended when the tab has one. `*` marks the agent's active terminal (the one `send-terminal` writes to by default).

#### Refresh the File Tree

Refresh the file tree sidebar after creating multiple files or making significant filesystem changes:

```bash
maestro-cli refresh-files [--agent <id>] [--background]
```

This one never disturbs you: it renders no notice and moves no selection, since the Files panel it refreshes is only drawn for the agent already on screen. `--background` is accepted and ignored, so an agent that passes it on every command does not get a usage error here.

#### Choose the Files Panel Directory

Show or set which directory an agent's Files panel lists: its working directory or one of its [Additional Directories](./general-usage#browsing-additional-directories). This is the same as the **⋯** switcher beside the path in the Files panel.

```bash
maestro-cli files-root [--agent <id>] [--json]              # show the current directory and the choices
maestro-cli files-root <directory> [--agent <id>] [--json]  # list that Additional Directory
maestro-cli files-root --main [--agent <id>] [--json]       # list the working directory again
```

The read prints the current directory, then each choice with its access (`read-only`, `write-only`, or `read-write`). An agent with no Additional Directories has nothing to switch to. Pass a directory or `--main`, not both. The switch changes only the view: the agent keeps running in its working directory, and nothing moves on screen. `--background` is accepted and ignored.

#### Refresh Auto Run Documents

Refresh the Auto Run document list after creating or modifying auto-run documents:

```bash
maestro-cli refresh-auto-run [--agent <id>] [--background | --focus]
```

Unflagged (or with `--background`), this never moves the view: an agent already on screen is refreshed silently, and an off-screen one is left alone, since its documents are re-read the moment you switch to it anyway. `--focus` **switches to the target agent** and flashes the document count on screen. This is the one verb whose default is background, because a focusing refresh only ever moved you when you were looking at a different agent.

| Flag           | Description                                                                      |
| -------------- | -------------------------------------------------------------------------------- |
| `--background` | Refresh without switching to the target agent, and without a flash (the default) |
| `--focus`      | Switch to the target agent while refreshing, and flash the count                 |

#### Notifications

Surface notifications in the running desktop app from any script, hook, or agent. Two delivery modes are available, both built on the same five-color design language so they feel unified:

- **Toast** - persistent notification that lands in the toast queue (top-right). Auto-dismisses by default. Use this when you want the user to see a result they may want to act on later, when an OS notification should also fire, or when the message benefits from being clickable to jump to a specific agent. Toasts can be made **sticky** with `--dismissible` so they require an explicit click to dismiss - use this for messages the user must acknowledge.
- **Center Flash** - momentary, single-slot center-screen confirmation that auto-dismisses (default 1.5s, max 5s). Use this for "I did the thing" feedback for a user-initiated action - clipboard acks, quick status nudges, brief success notes. Only one flash is visible at a time; firing a new one replaces the active one.

##### Color palette (shared by both)

Both commands accept `--color`, one of five canonical values:

| Color    | Looks like                  | When to use                                                         |
| -------- | --------------------------- | ------------------------------------------------------------------- |
| `theme`  | Active Maestro theme accent | **Default.** Generic confirmation with no semantic                  |
| `green`  | Success green               | Succeeded ("Build passed", "Tests green", "Deploy complete")        |
| `yellow` | Warning yellow              | Soft heads-up ("Quota at 60%", "Slow query detected")               |
| `orange` | Warm orange (`#f97316`)     | More emphatic warning ("Approaching context limit", "Quota at 90%") |
| `red`    | Error red                   | Failure / blocked ("CI failed", "Auth expired", "Sync error")       |

Pick `theme` when you don't have an opinion - the flash/toast will visually match whatever theme the user is running.

##### Toasts

```bash
# Default - themed, queue-based, auto-dismisses on the app's default schedule.
maestro-cli notify toast "Build" "Compiled in 3.2s"

# Pick a color and a custom timeout (in seconds, max 60).
maestro-cli notify toast "Tests" "All green" --color green --timeout 10
maestro-cli notify toast "Quota" "Approaching limit" --color orange --timeout 30
maestro-cli notify toast "Tests failing" "12 failures in auth.test.ts" --color red

# Sticky - user must click to dismiss. Cannot combine with --timeout.
maestro-cli notify toast "Action required" "Approve the PR before EOD" \
    --color red --dismissible

# Toast linked to an agent (clicking jumps to it).
maestro-cli notify toast "Auto Run done" "All tasks completed" --agent <agent-id>

# Jump to a specific AI tab inside the agent.
maestro-cli notify toast "Diff ready" "Switch to review tab" \
    --agent <agent-id> --tab <tab-id>

# Open a file in the agent's File Preview pane on click.
maestro-cli notify toast "Patch ready" "Open the diff" \
    --agent <agent-id> --open-file src/foo.ts

# Focus one of the agent's terminal tabs on click. The value is a tab id or
# its name; bare --open-terminal lands on the agent's active terminal tab.
maestro-cli notify toast "Dev server crashed" "Exit code 1" \
    --agent <agent-id> --open-terminal "Dev server"

# Open a URL in an in-app browser tab on the agent, or focus a browser tab
# that is already open (the id `open-browser` printed).
maestro-cli notify toast "Preview ready" "localhost:3000" \
    --agent <agent-id> --open-browser http://localhost:3000
maestro-cli notify toast "Docs updated" "Back to the page you had open" \
    --agent <agent-id> --open-browser-tab <browser-tab-id>

# Open an external URL in the system browser on click (outside Maestro).
maestro-cli notify toast "Run finished" "View logs" \
    --open-url https://example.com/logs

# Render an inline action link beneath the message body (separate from
# the body click). Useful for "view PR" style affordances.
maestro-cli notify toast "PR opened" "Auto Run completed" \
    --agent <agent-id> \
    --action-url https://github.com/org/repo/pull/42 --action-label "View PR"
```

| Flag                      | Description                                                                                         |
| ------------------------- | --------------------------------------------------------------------------------------------------- |
| `-c, --color`             | `green \| yellow \| orange \| red \| theme` (default: `theme`)                                      |
| `-t, --timeout <sec>`     | Auto-dismiss after N seconds (range: `(0, 60]`; omitted = app default)                              |
| `--dismissible`           | Sticky toast - no auto-dismiss, click to close. Mutually exclusive with `--timeout`                 |
| `-a, --agent <id>`        | Associate with an agent so clicking the toast jumps to it                                           |
| `--tab <id>`              | AI tab ID within the agent - clicking jumps to that tab. Requires `--agent`                         |
| `--open-file <path>`      | On click, switch to the agent and open the file in File Preview. Requires `--agent`                 |
| `--open-terminal [tab]`   | On click, focus a terminal tab on the agent (id or name; bare = its active one). Requires `--agent` |
| `--open-browser <url>`    | On click, open the URL in a new in-app browser tab on the agent. Requires `--agent`                 |
| `--open-browser-tab <id>` | On click, focus an existing in-app browser tab. Requires `--agent`                                  |
| `--open-url <url>`        | On click, open the URL in the system browser (outside Maestro)                                      |
| `--action-url <url>`      | Inline link rendered beneath the message body (separate from the body click - opens in browser)     |
| `--action-label <text>`   | Label for `--action-url` (defaults to the URL itself); requires `--action-url`                      |
| `--json`                  | JSON output for scripting                                                                           |

The body-click hierarchy is: the `--open-*` flags (mutually exclusive with each other) > `--agent` (+ optional `--tab`). A click on the body can therefore land on an AI tab, a File Preview tab, a terminal tab, an in-app browser tab, or the system browser. When the target tab has since been closed, the click still switches to the agent and says what was missing. `--action-url` is independent - it renders a separate inline link button and does not affect the body click.

##### Center Flash

```bash
# Default - themed, auto-dismisses after 1.5s.
maestro-cli notify flash "Deployed"

# Pick a color. Use --timeout in seconds (max 5).
maestro-cli notify flash "Tests passed" --color green
maestro-cli notify flash "Production deploy starting" --color orange --detail "v1.42.0"
maestro-cli notify flash "CI failed on main" --color red --timeout 5

# Add a second line of detail.
maestro-cli notify flash "Cache cleared" --detail "1.2 GB freed" --timeout 3
```

| Flag            | Description                                                    |
| --------------- | -------------------------------------------------------------- |
| `-c, --color`   | `green \| yellow \| orange \| red \| theme` (default: `theme`) |
| `-D, --detail`  | Optional mono-font second line shown beneath the message       |
| `-t, --timeout` | Auto-dismiss after N seconds (range: `(0, 5]`; default 1.5)    |
| `--json`        | JSON output for scripting                                      |

##### Speak

```bash
# Say one line aloud on the computer running Maestro, with a local voice.
maestro-cli notify speak "The deploy finished and the smoke tests pass."

# For scripts: {"success":true,"spoken":true,"text":"..."} or the reason it was not spoken.
maestro-cli notify speak "Backup complete" --json
```

The command waits until the line was heard and then prints `Spoken: <text>`. It uses the same queue as [spoken notices](./local-models#spoken-notices): lines never overlap, and each one starts 3 seconds after the last ended. Nothing is spoken while an A Cappella voice session is live; the command then exits `1` and prints the reason, for example `Not spoken (voice-session-active): ...` (with `--json`, the `code` and `error` fields). Text is limited to 600 characters, and markup (backticks, asterisks, links) is removed before it is spoken. Empty text, or text over 600 characters, exits `2`. The command needs the desktop app.

This is an explicit request, so it speaks whatever **Speak When an Agent Finishes** is set to. It is the command-line form of the **Test** button in **Settings -> Notifications**.

To speak a line every time an agent finishes, set the mode with `maestro-cli settings set spokenNotices <off|unfocused|always>`. To add a short summary of what the agent did, assign a model to the **Spoken notices** task with `maestro-cli models assign spoken-notices local:<model-id>`.

| Flag     | Description               |
| -------- | ------------------------- |
| `--json` | JSON output for scripting |

##### Caps and dismissibility

External (CLI/web) callers are capped to **5 seconds** for Center Flash and **60 seconds** for Toast. The cap exists so external scripts can't stick a permanent overlay on the user. The only way to leave a notification on screen indefinitely is `--dismissible` on a toast - there is no equivalent for Center Flash (it is, by design, momentary).

Both commands support `--json` for scripting. Toasts respect the user's notification settings (audio feedback, OS desktop notifications) configured in the app.

### Voice

`maestro-cli voice` is the command-line form of A Cappella, the voice interface ([Voice Mode](./voice-mode)). It starts and ends sessions, drives the HUD controls, chooses the microphone, providers and voice, stores cloud keys, manages paired devices, and trains the wake word. Every verb reaches the same main-process function as its button, so a session started here is the session the HUD shows. A Cappella is an Encore Feature that is off by default: `maestro-cli encore enable aCappella` turns it on, and enabling it opens no device and downloads nothing.

| To do this                                     | Run                                                                                                                                                 |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| See whether voice is ready, and what blocks it | `voice status`                                                                                                                                      |
| Start or end a session                         | `voice start [--conductor \| --agent <id> [--tab <id>] \| --agent <id> --document <path> \| --quick-chat] [--paused]`, `voice stop`                 |
| Open or shut the microphone, send now          | `voice listen on\|off [--send]`, `voice send`, `voice stop-reply`                                                                                   |
| Open mic, wake word, or push-to-talk           | `voice listen-mode open\|wake-word\|push-to-talk`                                                                                                   |
| Re-aim, change the pause, volume, mute         | `voice scope conductor\|agent\|tab [--agent <id>] [--tab <id>]`, `voice wait [<ms>\|default]`, `voice volume <0.1-1>`, `voice mute`, `voice unmute` |
| Choose the microphone                          | `voice input list`, `voice input set <device-id>\|default`                                                                                          |
| Choose providers and the voice                 | `voice providers list\|set <slot> <id>`, `voice voices list\|studio\|set <id>\|preview [<id>]`                                                      |
| Store a cloud key                              | `voice credentials list\|set\|test\|clear <service>` (`openai`, `elevenlabs`, `anthropic`)                                                          |
| Manage paired devices                          | `voice devices list\|rename\|revoke\|forget\|revoke-all\|disconnect\|discovery\|test-connection\|turn-credential`                                   |
| Set the models local voice needs               | `voice setup [--download]`, or `open voice-setup` for the **Set up voice** dialog                                                                   |
| See where the time went, or self-test          | `voice latency`, `voice self-test`                                                                                                                  |
| Give one agent its own wake phrase             | `voice wake-phrase list\|set <agent> <phrase>\|clear <agent>`                                                                                       |
| Train the wake word                            | `voice wake record\|stop\|add\|undo\|clear-background\|train\|status\|list\|remove\|test`                                                           |

```bash
# Is it ready? Prints what blocks a session by name (a model missing, the mic permission, the feature off).
maestro-cli voice status

# Talk to the Conductor, or to one agent, with the microphone shut until you open it (push-to-talk)
maestro-cli voice start --conductor
maestro-cli voice start --agent <agent-id> --paused
maestro-cli voice listen on
maestro-cli voice listen off --send     # shut the microphone and send what was said
maestro-cli voice stop

# Talk about one document with an agent
maestro-cli voice start --agent <agent-id> --document docs/plan.md
```

A session needs a person at the microphone, so an agent drives voice for the user, not instead of them. Notes:

- **One session, one window.** `voice start` opens the HUD in the window you are looking at. `voice start --quick-chat` opens the Quick Chat window instead and locks the session to its chat, so `voice scope` is refused for it.
- **With voice switched off**, only the verbs that end or remove something work, so a stuck session can always be ended and a key or a phone removed: `stop`, `credentials list` and `clear`, `devices list`, `revoke`, `revoke-all`, `forget`, `disconnect`, `discovery`, and `turn-credential status` and `clear`, and `wake list`, `stop`, and `remove`. The others refuse with _A Cappella is switched off. Turn it on with "maestro-cli encore enable aCappella", or in Settings > Plugins._
- **With voice on and the app closed**, `voice providers set`, `voice voices set`, and `voice wake-phrase` write the settings file and say _Saved. The running app was not told (...); it applies at the next start._
- **A missing capability is refused by name.** If a model is not installed or a provider is not set up, `voice start` says which slot and how to fix it (`voice setup --download`, `voice credentials set`). It never switches to a cloud provider you did not choose.
- **A document session** (`voice start --document <path>`) needs `--agent` and takes no `--tab`; otherwise it refuses with `--document needs --agent <id> (the agent the document is discussed with) and no --tab.` The spoken turns land in the same conversation as the file preview's [document chat](./general-usage#chatting-with-a-document). The chat panel itself has no verb yet: `open-file <path>` opens the preview, and you type into the panel in the app.
- **Push-to-talk has no "hold" on the command line.** `listen on` is the press, `listen off` (with `--send` to send what was said) is the release.
- **Providers and voices** are written to the settings file (so they work with Maestro closed) and then applied to a running session. A swap the app refuses because a turn is in flight is reported as saved but not applied, with the reason, and takes effect when the turn ends. `voice voices preview` is refused while a session is live.
- **Cloud keys** are read from standard input and kept in the OS keychain. No verb takes one as an argument or prints one: `pbpaste | maestro-cli voice credentials set openai`.
- **Paired devices.** `revoke`, `forget` and `revoke-all` ask for confirmation on a terminal. With no terminal, or under `--json`, they exit `2` unless `--yes` is passed. Approving or denying a new pairing has no verb on purpose: it is a decision only a person at the computer makes, in the app.
- **A wake phrase for one agent** (`wake-phrase set`) rewrites only that agent's entry, leaving every other agent's phrase as it was. In this build the phrase is saved but not yet listened for: the wake word hears only the main phrase (see [Wake word](./voice-mode#wake-word)).
- **Every voice setting** is also reachable with `settings get|set|reset acappella.<path>`, checked against the bounds the Voice panels use (see [Managing Settings](#managing-settings)).

#### Training the wake word

`maestro-cli voice wake` teaches the A Cappella wake word a phrase from your own recordings. It is the command-line form of **Train** in Settings > Plugins > A Cappella > Settings > Voice Controls, and it reaches the same code, so a recording started here and one started in Settings are the same recording. See [Training your own wake phrase](./voice-mode#training-your-own-wake-phrase) for what the training does.

```bash
# Record the phrase with the microphone. Each time you say it is one recording.
maestro-cli voice wake record "hey scout"
maestro-cli voice wake stop

# Record about 30 seconds of ordinary speech that is NOT the phrase.
maestro-cli voice wake record "hey scout" --other-speech
maestro-cli voice wake stop

# Or bring recordings as 16-bit PCM WAV files: one take of the phrase per file.
maestro-cli voice wake add "hey scout" takes/*.wav
maestro-cli voice wake add "hey scout" --other-speech talking.wav

# Train, then see what it measured.
maestro-cli voice wake train "hey scout"
maestro-cli voice wake status "hey scout"

# Everything that has been recorded, and housekeeping.
maestro-cli voice wake list
maestro-cli voice wake undo "hey scout"              # drop the newest recording
maestro-cli voice wake clear-background "hey scout"  # record the other speech again
maestro-cli voice wake remove "hey scout"            # delete the model and every recording
```

`record` opens the microphone on the computer running Maestro and returns at once; `stop` ends the run and closes it. A run that hears nothing for 45 seconds closes itself. `add` is the route for an agent, which has no microphone: it keeps going past a file the app will not take (too short, too long, not a WAV), says why, and still exits non-zero when any file was skipped, with `success: false` and the skipped list under `--json`. `train` waits until training finishes. `status`, `record`, `undo`, `clear-background` and `train` take the phrase as optional and use the configured wake phrase when it is left out. `--background` is the old spelling of `--other-speech` and still works, though `reference` and the shell completions no longer list it.

Training needs at least 8 recordings of the phrase and 12 seconds of other speech. When the app refuses a request on purpose (a voice session holds the microphone, there is not enough recorded yet, A Cappella is switched off) the command prints the reason and exits non-zero. Only `record`, `add`, and `train` need A Cappella switched on; `test`, `status`, `list`, `stop`, `undo`, `clear-background`, and `remove` work with it off.

| Flag                | Description                                                             |
| ------------------- | ----------------------------------------------------------------------- |
| `--other-speech`    | `record` and `add`: the audio is ordinary speech, not the phrase        |
| `--seconds <n>`     | `test`: how long to listen, 1 to 60 (default 10)                        |
| `--sensitivity <n>` | `test`: try a sensitivity from 0 to 1 without saving it                 |
| `--json`            | JSON output for scripting: `{"success":true,"status":{...}}` or `error` |

`voice wake test [phrase]` runs the wake word alone for a few seconds and counts how often it fired, the Test button next to the phrase. Say the phrase, and say something else, to see both numbers.

### Configuring Auto-Run

Set up and optionally launch an auto-run session with one or more markdown documents. Documents must be `.md` files containing `- [ ]` checkbox tasks.

For an agent on an SSH remote, the documents are on the remote, so the CLI does not look for them on this computer. Give each one as an absolute path on the remote, or relative to the agent's Auto Run folder (`2026-12-13-Markets/MARKETS-01.md`). The run executes on the remote, as it does when you start it from the Auto Run tab.

```bash
# Configure documents for auto-run
maestro-cli auto-run doc1.md doc2.md

# Configure and immediately launch
maestro-cli auto-run doc1.md doc2.md --agent <agent-id> --launch

# Add a custom prompt for the agent
maestro-cli auto-run doc1.md --prompt "Focus on test coverage"

# Save as a reusable playbook
maestro-cli auto-run doc1.md doc2.md --save-as "Auth Rewrite"

# Enable looping (re-run documents after completion)
maestro-cli auto-run doc1.md --loop --launch

# Loop with a maximum number of iterations
maestro-cli auto-run doc1.md --loop --max-loops 3 --launch

# Reset task checkboxes on completion (useful with looping)
maestro-cli auto-run doc1.md --reset-on-completion --loop --launch

# Run the auto-run inside a fresh git worktree on a dedicated branch
maestro-cli auto-run doc1.md --agent <agent-id> --launch \
  --worktree --branch feature/auto-x --worktree-path ../repo-auto-x

# Open a PR against the repo's default branch when the auto-run finishes
maestro-cli auto-run doc1.md --agent <agent-id> --launch \
  --worktree --branch feature/auto-x --worktree-path ../repo-auto-x \
  --create-pr

# Target a specific base branch for the PR
maestro-cli auto-run doc1.md --agent <agent-id> --launch \
  --worktree --branch feature/auto-x --worktree-path ../repo-auto-x \
  --create-pr --pr-target-branch develop

# Run this one auto-run on a different model than the agent's default
maestro-cli auto-run doc1.md --agent <agent-id> --launch --model opus

# Override the reasoning effort too (provider-dependent)
maestro-cli auto-run doc1.md --agent <agent-id> --launch --model opus --effort high
```

| Flag                            | Description                                                                                               |
| ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `-a, --agent <id>`              | Target agent to run the documents (partial ID supported)                                                  |
| `-p, --prompt <text>`           | Custom prompt/instructions for the agent                                                                  |
| `--loop`                        | Enable looping (re-run documents after completion)                                                        |
| `--max-loops <n>`               | Maximum number of loop iterations (implies `--loop`)                                                      |
| `--save-as <name>`              | Save the configuration as a named playbook                                                                |
| `--launch`                      | Immediately start the auto-run after configuring                                                          |
| `--reset-on-completion`         | Reset task checkboxes when documents complete                                                             |
| `--worktree`                    | Run the auto-run inside a git worktree (requires `--launch`, `--branch`, and `--worktree-path`)           |
| `--branch <name>`               | Branch name for the worktree (created if it does not exist)                                               |
| `--worktree-path <path>`        | Filesystem path for the worktree (must be a sibling of the repo, not nested inside it)                    |
| `--create-pr`                   | Open a GitHub PR when the auto-run completes successfully                                                 |
| `--pr-target-branch <branch>`   | Target branch for the PR (defaults to the repo's default branch)                                          |
| `--model <model>`               | Model to use for this run only, overriding the agent's configured default                                 |
| `--effort <effort>`             | Reasoning effort for this run only, overriding the agent's configured default                             |
| `--ignore-model-hints`          | Skip the documents' `MAESTRO:MODEL` markers; every task runs at `--model`/`--effort` or the agent default |
| `--per-document`                | One agent turn per document instead of one per task. `--save-as` keeps this choice in the playbook        |
| `--no-auto-resume`              | Stay paused after an agent error, instead of resuming the run on its own                                  |
| `--auto-resume-after <minutes>` | Minutes between auto-resume attempts (default 5)                                                          |
| `--max-auto-resumes <n>`        | Most auto-resume attempts before the run stays paused (default 5)                                         |
| `--background`                  | Skip the notices a `--worktree` launch shows while it sets up (errors still show)                         |

`--model` and `--effort` are **run-scoped**: they apply to every task spawn in
this auto-run and are never written back to the agent. The agent's interactive
tabs keep using its configured default, and the override disappears when the run
ends. Omit them to use the agent default. They are honored in worktree mode too,
without changing the child worktree session's own configured model. See
[Per-run model override](#per-run-model-override) for the full picture.

Every document must sit inside the agent's Auto Run folder. A saved playbook
stores each one relative to that folder, so `--save-as` and `--launch` both
refuse a document outside it and name the file. When a saved playbook names a
document that no longer exists, `maestro-cli playbook` fails with
`DOCUMENT_NOT_FOUND` and lists the missing paths.

Worktree mode reuses the desktop app's Auto Run pipeline: the app creates the
worktree (or reuses an existing one on the same repo), checks out the requested
branch, dispatches the agent inside the worktree, and - when `--create-pr` is
set - runs `gh pr create` once the batch completes. See
[Git Worktrees](git-worktrees.md) for more on worktree behavior.

### Controlling a Running Auto Run

Once an Auto Run is going, these commands stop it or recover it from an error pause - the counterpart to launching with `auto-run --launch`. They require the desktop app to be running.

```bash
# Stop the active Auto Run for an agent (it finishes the current task or goal iteration first)
maestro-cli stop-auto-run -a <agent-id>

# Run it again on a run already stopping to end it now, like the Force Kill button
maestro-cli stop-auto-run -a <agent-id>

# When an Auto Run pauses on an error, choose how to proceed:
maestro-cli resume-auto-run -a <agent-id>   # clear the error and continue
maestro-cli skip-auto-run -a <agent-id>     # skip the failing document, continue with the next
maestro-cli abort-auto-run -a <agent-id>    # stop the run entirely

# Revert all completed [x] tasks back to [ ] in one document so it can re-run
maestro-cli reset-auto-run-tasks loop/step-1.md -a <agent-id>

# Delete a saved playbook (find IDs with "list playbooks -a <agent-id>")
maestro-cli remove-playbook <agent-id> <playbook-id>
```

The filename for `reset-auto-run-tasks` is relative to the agent's Auto Run folder; absolute paths and `..` traversal are rejected.

### Steering a Running Auto Run

A steering note changes a run's direction without stopping it: the note parks until the run dispatches its next task, then opens that task's prompt. These are the CLI half of the **Steer Auto Run** button in the Thought Stream. See [Steering a Run in Flight](autorun-playbooks.md#steering-a-run-in-flight) for what the agent is told to do with a note.

```bash
# Send a note; it is delivered at the start of the next task
maestro-cli steer-auto-run send "Use the v3 endpoint for the rest of these tasks" -a <agent-id>

# Read the notes still waiting, and each delivered note with its task's reply
maestro-cli steer-auto-run list -a <agent-id>
maestro-cli steer-auto-run list -a <agent-id> --json   # includes each full reply

# Take back a note no task has read yet (accepts a unique id prefix)
maestro-cli steer-auto-run cancel <note-id> -a <agent-id>

# Clear a delivered note and its reply once read (delivery id from list; accepts a unique prefix)
maestro-cli steer-auto-run dismiss <delivery-id> -a <agent-id>
```

`send` is refused when no Auto Run is active on the agent, or when the run belongs to another Maestro client: there is no next task to hand the note to. A note longer than 4000 characters is refused rather than cut to fit. `list` keeps working after the run ends, since the reply to a run's last note arrives as it finishes; the notes are cleared when the next run starts, or one delivery at a time with `dismiss`. `send --background` queues the note without the on-screen "Steering note queued" flash.

### Reviewing an Agent's Diff

Pin review comments to lines of an agent's current `git diff`, then send them to the agent as one review. These are the CLI half of the [Git Diff viewer's review comments](diff-review.md): the comments are the same ones the viewer's **Review** tray shows, and `send` runs the same code as its **Send Review** button.

```bash
# Comment on lines 12-14 of the new version of a file
maestro-cli diff-review add src/app.ts 12-14 "Parse RETRIES as a number" -a <agent-id>

# Comment on a removed line (numbered in the previous version)
maestro-cli diff-review add src/app.ts 7 "Why remove this?" --side old -a <agent-id>

# Read the pending comments; outdated ones are flagged
maestro-cli diff-review list -a <agent-id>

# Reword one in place, keeping its id and lines (accepts a unique id prefix)
maestro-cli diff-review edit <comment-id> "Parse RETRIES with parseInt" -a <agent-id>

# Drop one (accepts a unique id prefix), or all of them
maestro-cli diff-review remove <comment-id> -a <agent-id>
maestro-cli diff-review clear -a <agent-id>

# Send every current comment as one queued prompt
maestro-cli diff-review send -a <agent-id>                  # in a new tab
maestro-cli diff-review send -a <agent-id> --tab <tab-id>   # in one of the agent's tabs
maestro-cli diff-review send -a <agent-id> --compose        # put it in that tab's message box instead
```

The lines must be ones the diff shows, inside one hunk, as in the viewer. A comment whose lines changed since it was written is outdated: `list` flags it, and `send` leaves it pending and reports it rather than point the agent at the wrong code. `send` is quiet by default (no agent or tab switch, no flash), since an agent calling it is not the person looking at the screen; `--focus` takes the user to the agent the way the button does.

### Reviewing a File

Pin review comments to lines of any file, then send them to an agent as one review. These are the CLI half of the [File Preview's review comments](file-review.md): the comments are the same ones the file tab's **Review** tray shows, and `send` runs the same code as its **Send Review** button. Each verb names the file first; a relative path is resolved against your shell's directory, and the lines are quoted from the file on disk.

```bash
# Comment on line 3, or lines 4-5
maestro-cli file-review add docs/plan.md 3 "Say which parser" -a <agent-id>
maestro-cli file-review add docs/plan.md 4-5 "Merge these into one step" -a <agent-id>

# Read the pending comments; outdated ones are flagged
maestro-cli file-review list docs/plan.md -a <agent-id>

# Reword one in place, or drop one (both accept a unique id prefix), or all of them
maestro-cli file-review edit docs/plan.md <comment-id> "Name the YAML parser" -a <agent-id>
maestro-cli file-review remove docs/plan.md <comment-id> -a <agent-id>
maestro-cli file-review clear docs/plan.md -a <agent-id>

# Send every current comment as one queued prompt
maestro-cli file-review send docs/plan.md -a <agent-id>                  # in a new tab
maestro-cli file-review send docs/plan.md -a <agent-id> --tab <tab-id>   # in one of the agent's tabs
maestro-cli file-review send docs/plan.md -a <agent-id> --compose   # put it in the agent's message box instead
```

A comment whose lines changed since it was written is outdated: `list` flags it, and `send` leaves it pending and reports it. As with `diff-review send`, `send` is quiet by default; `--focus` takes the user to the agent the way the button does. `--tab` takes a tab id or a unique prefix of one, and `send` prints the id of the tab the review went to.

### Checking Status

Check if the Maestro desktop app, or a [headless host](#headless-host-maestro-cli-host), is running and reachable:

```bash
maestro-cli status
```

Returns the port and agent count, and names a headless host as one. With nothing running, it says so and points at `maestro-cli host start`.

### Diagnosing Problems (`doctor`)

When a command isn't working, `doctor` runs a checklist covering the most common causes in one shot: the desktop app reachable, the running build's version vs. this CLI's, whether the running app understands newer commands, and whether configured SSH remotes are well-formed.

```bash
maestro-cli doctor
maestro-cli doctor --json
```

```
  ✓ Discovery file present - port 54748
  ✓ App process alive - pid 10510
  ⚠ Version match - App is 0.17.1 but CLI is 0.17.2. Rebuild/restart whichever is behind.
  ✓ WebSocket reachable
  ✓ App handles commands
  ✓ SSH remotes - 2 configured, all well-formed
```

The version and "App handles commands" checks catch the most common gotcha: a freshly-built CLI talking to an older desktop app that's still running. When the app is behind, new commands fail because their handlers don't exist in the running build - rebuild and restart the desktop app. The CLI surfaces this directly: a command the running app doesn't recognize fails fast with "The running Maestro app does not support the '...' command" instead of a generic timeout.

### Checking a Claude Code Update (`claude-canary`)

Claude Code updates itself while Maestro runs, and a new release can change the TUI that interactive-mode Claude agents run through. After every Claude Code (or Maestro) update, the desktop app runs one cheap test turn through maestro-p and raises a sticky toast if it fails. `claude-canary` reads the last result, including what Claude Code showed on screen when it failed:

```bash
maestro-cli claude-canary          # last result
maestro-cli claude-canary --run    # run the test turn now; exits 2 if Claude Code fails it
maestro-cli claude-canary --json
```

The canary runs only on an account that already has an authenticated usage snapshot, and needs the desktop app.

### Claude Dialog Fixes (`harness-rules`)

Claude Code sometimes adds or rewords a startup dialog, and a TUI-mode Claude agent then stalls on it. Maestro downloads signed dialog rules from runmaestro.ai to answer new dialogs without an app update (Settings, General, Updates, "Claude dialog fixes"). Checks run only while some Claude Code agent can run in TUI mode.

```bash
maestro-cli harness-rules            # setting, whether checks run and why, pack serial and expiry, rules in force, last check
maestro-cli harness-rules check      # fetch now; exits 2 if the check fails or the pack is rejected
maestro-cli harness-rules disable    # stop checking and delete the downloaded pack (enable turns it back on)
maestro-cli harness-rules --json
```

Needs the desktop app.

### Shell Completions

Generate a completion script for your shell and source it:

```bash
# zsh - add to a directory on your fpath, or source from ~/.zshrc
maestro-cli completions zsh > ~/.maestro-cli-completion.zsh
echo 'source ~/.maestro-cli-completion.zsh' >> ~/.zshrc

# bash
maestro-cli completions bash >> ~/.bashrc

# fish
maestro-cli completions fish > ~/.config/fish/completions/maestro-cli.fish
```

The script is generated by introspecting the live command tree, so regenerating it after a CLI upgrade picks up new commands and flags automatically. The full command list is also available as `maestro-cli reference` (Markdown or `--format json`); [docs/cli-reference.md](cli-reference.md) is generated from it via `npm run gen:cli-reference`.

## Headless Host (`maestro-cli host`)

`maestro-cli host` runs Maestro's runtime with no desktop app: on a server, in a container, or on a laptop where the app is closed. The host owns the data directory the way the desktop does and serves the same WebSocket bridge, so `maestro-cli` commands attach to it exactly as they attach to the app. It runs:

- **Agents**: create, update, rename, move between groups, and remove them.
- **Chat turns** sent with `maestro-cli dispatch` (including `--new-tab` and `--queue`). A message to a busy agent waits its turn in the agent's queue instead of being turned away.
- **Auto Run**: `maestro-cli auto-run --launch` and goal-driven runs, with `auto-run stop`, `resume`, `skip`, and `abort`. A run keeps going after the terminal that started it closes.
- **Group chats** and **consults** between agents.
- **Maestro Cue**, when Cue is on in the shared settings and no other engine holds the Cue lock. This is the only way to run Cue subscriptions with `action: autorun` without the desktop: `maestro-cli cue engine start` has no runtime to run an Auto Run in and fails those runs.

```bash
# Start a detached host on the default data directory
maestro-cli host start

# Is it up, and what is it doing?
maestro-cli host status

# Stop it (refuses while work is in flight)
maestro-cli host stop

# Wait up to 10 minutes for the work in flight, then stop
maestro-cli host stop --wait 600
```

### `host start`

Starts the host as a detached process and returns once it is listening. The host keeps running after the shell that started it exits.

| Flag                     | Description                                                                                                                                                                                                                                          | Default                       |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `--data-dir <path>`      | Maestro data directory to serve                                                                                                                                                                                                                      | resolved like the desktop app |
| `--dev`                  | Use the development data directory                                                                                                                                                                                                                   | -                             |
| `--port <port>`          | Port to listen on (always `127.0.0.1`)                                                                                                                                                                                                               | any free port                 |
| `--stop-grace <seconds>` | On SIGTERM or SIGINT, wait this long for the work in flight before stopping. `0` stops at once                                                                                                                                                       | `30`                          |
| `--no-prevent-sleep`     | macOS: let the Mac sleep even while work is in flight. By default the host holds a `caffeinate -i` child while a turn, an Auto Run, a group chat round, a consult or a Cue run is in flight, and releases it when idle. No effect on other platforms | -                             |
| `--foreground`           | Serve in this process instead of detaching. What the detached child runs, and what a service manager such as systemd should run                                                                                                                      | -                             |
| `--json`                 | Output as JSON (for scripting)                                                                                                                                                                                                                       | -                             |

`start` reports the pid, the port, the log file, and where Cue stands. `host status --json` reports `preventingSleep: true` while a macOS host holds the Mac awake. A Cue that did not start does not fail the start: the host still serves turns and Auto Runs, and the output says Cue is not running and why.

**Signals.** SIGTERM or SIGINT (`systemctl stop`, `systemctl restart`, Ctrl+C on `--foreground`) drains the host: it waits up to `--stop-grace` seconds for chat turns, Auto Runs, group chat rounds, consults, and Cue runs to finish, then stops. A second signal stops it at once. New work is not turned away during the wait, so work that starts in it is waited for too, up to the same deadline. Keep the grace below your service manager's own stop timeout (systemd sends SIGKILL after 90 seconds by default), with a few seconds to spare: Cue runs still going when the grace runs out get up to about 7 more seconds to exit after they are stopped.

Cue drains the way [`cue engine start`](/maestro-cue-server#stop) does. On the first signal every trigger is disarmed at once, so no subscription fires while the host waits, and events already accepted by Cue remain queued instead of run. Cue runs in flight get the same `--stop-grace`; the ones still running when it ends are stopped and recorded as `stopped`. Queued events and fan-ins still waiting on sources are saved and pick up on the next start of whichever Cue engine serves the data directory. A second signal stops every Cue run and kills its processes at once, and still saves the queue. `host stop` and a host that lost its data directory drain Cue the same way with no wait. Switching Cue off in the settings while the host runs is not a shutdown: it stops the runs and clears the queue, as on the desktop.

### `host status`

Reports the host's pid, uptime, version, the holder of the data directory's lock, how many clients are attached, the work in flight, the Cue state, and whether the host answers with Auto Drive. If another Cue engine takes the Cue lock over while the host runs (the host was suspended long enough for its lock to go stale, say), the host stops its Cue runs and gives Cue up, and the Cue state names the new holder (`not running here: desktop pid 1234 holds the Cue lock`) instead of `running`. The host does not take Cue back on its own: switching Cue off and on again in the settings, or restarting the host, tries again. With no host it exits with code `3` and names whoever holds the lock, if anyone does (a TUI hosting in its own process, say). It reports on a headless host only: while the desktop app is the host, it says so, with the app's pid and version, and exits with code `3`. With `--json` that is `running: false` and a `desktop` object holding the `pid` and `version`.

| Flag                | Description                        | Default                       |
| ------------------- | ---------------------------------- | ----------------------------- |
| `--data-dir <path>` | Maestro data directory             | resolved like the desktop app |
| `--dev`             | Use the development data directory | -                             |
| `--json`            | Output as JSON (for scripting)     | -                             |

### `host auto-drive`

`host auto-drive [on|off]` shows or sets whether this host answers finished turns itself with [Auto Drive](/general-usage#auto-drive), while no desktop is connected. It is off by default: each answer starts another turn, and nobody may be watching. A running host follows the change at once.

The switch only says who answers. Each agent still needs Auto Drive of its own on this host, so run `update-agent` on the host's machine:

```bash
maestro-cli update-agent <agent-id> --auto-drive "Say yes to a commit. Never push."
maestro-cli host auto-drive on
```

- **The model must be a provider.** A headless host has no local models or endpoints. If the Auto Drive task is set to one of those, the turn waits for you and the host's log says why.
- **One answer per turn.** While the host answers for an agent, a connected Maestro leaves that agent's turns to it. A Maestro older than this feature does not know that and may answer too, so update both.
- **Problems go to the host's log**, not to a notification. The limit on messages in a row is the same as on the desktop.

| Flag                | Description                        | Default                       |
| ------------------- | ---------------------------------- | ----------------------------- |
| `--data-dir <path>` | Maestro data directory             | resolved like the desktop app |
| `--dev`             | Use the development data directory | -                             |
| `--json`            | Output as JSON (for scripting)     | -                             |

### `host endpoint`

Prints the endpoint of the host serving the data directory, for [Federation](/federation) over SSH: a laptop runs `maestro-cli host endpoint --json` on the remote through the SSH remote it already has, and SSH is the authentication. With `--json` it prints `{running, port, token, cliSecret, version, pid}`, or `{running: false}` with exit code `3` when no host is running. Without `--json` it prints the pid, port and version only: the token and the CLI secret never reach a terminal or a log. On macOS and Linux it refuses, and prints neither, when the discovery file (`cli-server.json`) can be read by any user but its owner.

| Flag                | Description                                       | Default                       |
| ------------------- | ------------------------------------------------- | ----------------------------- |
| `--data-dir <path>` | Maestro data directory                            | resolved like the desktop app |
| `--dev`             | Use the development data directory                | -                             |
| `--json`            | Output as JSON, with the token and the CLI secret | -                             |

### `host stop`

Asks the host to stop and waits for its process to exit. While `--wait` waits, the host starts nothing new: messages stay in its queue, Auto Runs are refused, and Cue pauses. If the wait ends without a stop, the host picks all of that up again within about 10 seconds. With work in flight (a chat turn, an Auto Run, a group chat round, a consult, or a Cue run) it refuses, names the work, and exits `1`, unless `--wait` or `--force` says otherwise. It does not stop the desktop app: while the app is the host, it says so and exits `1`.

| Flag                | Description                                                                                                                                                        | Default                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| `--data-dir <path>` | Maestro data directory                                                                                                                                             | resolved like the desktop app |
| `--dev`             | Use the development data directory                                                                                                                                 | -                             |
| `--wait [seconds]`  | Instead of refusing, wait for the work in flight to finish, then stop. If work is still running at the deadline, exit `5` and leave the host running. Never forces | `300` when given no value     |
| `--force`           | Stop even with work in flight. A running Auto Run records how it ended first                                                                                       | -                             |
| `--json`            | Output as JSON (for scripting)                                                                                                                                     | -                             |

### `remote-host install`, `remote-host status`, `remote-host start`, `remote-host stop`, and `remote-host uninstall`

Install, check, and start the `maestro-cli host` on an SSH remote, for [Federation](/federation) over SSH. Federation is opportunistic: every SSH remote takes part unless it opted out with `update-ssh-remote <id> --federation off`, and these verbs refuse a remote that opted out. The `<ssh-remote>` argument is the remote's name or its ID (a unique prefix works).

`remote-host install` copies this machine's `maestro-cli` to the remote over one SSH call, as the SSH user, and installs it under `~/.maestro`. The same version runs on both sides, so there is no version skew. The bundle is plain JavaScript; what differs per platform is Node.js and the SQLite module, and the remote picks both for its own OS and CPU:

| On the remote             | What it uses                                                                                                                             |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Operating system          | Linux, macOS, or Windows through Git Bash or WSL (the same POSIX shell an SSH agent needs there)                                         |
| CPU                       | x64 or arm64                                                                                                                             |
| Node.js                   | Its own Node.js 22 or newer when it has one, else Node.js 24 from nodejs.org, checked against its SHA-256 list                           |
| SQLite (`better-sqlite3`) | Installed with npm for that Node.js. A prebuilt binary when one exists, else built from source (needs python3, make, and a C++ compiler) |

The new install is staged next to the old one and swapped in only once SQLite loads and the CLI runs, so a failed install leaves the old one working. A second run with the same version does nothing; an older install is upgraded; a newer one is left alone. `~/.maestro/bin` comes first on the PATH every SSH spawn gets, so the installed CLI wins over an older copy.

| Flag                  | Description                                                                                                                                                                                                                                          | Default |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--start`             | Start the host once the CLI is in place. A desktop app that runs on the remote tells it, too                                                                                                                                                         | -       |
| `--force`             | Install even when the remote has a `maestro-cli` Maestro did not install (Maestro.app, the server bundle). Maestro's copy then takes precedence; the other one is not touched                                                                        | -       |
| `--restart`           | Replace a running host on an older version: stop it with `host stop --wait` (work in flight finishes first), upgrade, start it again. Without it, the install refuses with `host-running`                                                            | -       |
| `--no-service`        | Do not register the host with the remote's service manager. By default the install writes a systemd user unit (Linux) or a launchd agent (macOS without Maestro.app), turns lingering on where the SSH user may, and lets the service start the host | -       |
| `--timeout <seconds>` | Give up on the install after this many seconds                                                                                                                                                                                                       | `600`   |
| `--json`              | Output as JSON (for scripting), with the `cli` action (`installed`, `upgraded`, `current`, `newer`), the platform, the Node.js version and where it came from, and the start result                                                                  | -       |

```bash
maestro-cli remote-host install build-box --start
maestro-cli remote-host install build-box --restart   # upgrade a running host
```

A refusal names its cause and the fix, with a `code` in `--json`: `unsupported-os`, `unsupported-arch`, `foreign-cli`, `host-running`, `node-download` (the remote cannot reach nodejs.org and has no Node.js 22+), `sqlite-install`, and so on. It never asks for sudo and runs only as the SSH user, and the install writes nothing outside `~/.maestro` (npm's cache goes to `~/.maestro/npm-cache` too). Registering the service adds `~/.config/systemd/user/maestro-host.service` or `~/Library/LaunchAgents/sh.maestro.host.plist`, unless `--no-service`. The launcher finds Node.js each time it runs (Maestro's own copy, then the one used at install time, then `node` on PATH), and an install whose launcher no longer runs is replaced by `remote-host install --force` (the desktop offers **Reinstall maestro-cli**). The new launcher is written before the swap, and the old install comes back if either step fails.

`remote-host status` makes one SSH call and reports whether Maestro is installed on the remote (with the fix when it is not), whether a host is running there (its pid, its port on the remote's loopback and its version), and the version skew against this CLI: `none`, `remote-older`, `remote-newer` or `unknown`. It also says whether the remote can run hosted agents (`hostedAgents` in `--json`: `supported`, `not-installed`, `too-old` or `version-unknown`, judged against `minHostVersion`, the first release whose host can import an agent). The running host's version is judged first, the remote CLI's only when no host runs. The desktop's **Hosted agent** switch in **Edit Agent > SSH** runs the same check. It exits `0` with a running host and `3` when no host runs or Maestro is not installed. `remote-host start` runs `maestro-cli host start` on the remote, as the SSH user, when no host is running there, then reports status the same way. It does nothing when a host already runs. The SSH calls run one after the other, never at the same time. Neither verb prints the host's token or CLI secret, with or without `--json`. A timeout exits `5`, and a remote CLI too old to know `host endpoint` exits `4`.

```bash
maestro-cli remote-host status build-box
maestro-cli remote-host start build-box --json
```

| Flag                  | Description                                      | Default |
| --------------------- | ------------------------------------------------ | ------- |
| `--timeout <seconds>` | Give up on each SSH call after this many seconds | `60`    |
| `--json`              | Output as JSON (for scripting)                   | -       |

`remote-host status` also reads the boot service (a second SSH call, after the first): whether a systemd user unit or a launchd agent is registered, whether it starts the host at boot or login, and whether it runs now. `--json` carries it as `service`.

`remote-host stop` undoes `start`: it disables the boot service first, so nothing starts the host again, then stops the host with `host stop --wait 120` (work in flight finishes first) and reports what it stopped. The install and the host's data stay. While the host still holds agents, it names them with their count and changes nothing; move them back first (`maestro-cli unlift <agent>`), or pass `--force`, which leaves them behind on the remote (their data stays there, and nothing runs them). A running host is always asked for its agents, and asked again right before anything changes; when they cannot be read, they count as held. A host counts as stopped only when its CLI answers `"running": false`; a failed or unreadable answer (for example a discovery file other users can read) leaves its state unknown, and the verb changes nothing without `--force`. A running host whose CLI does not say whether it is headless or the desktop app (an earlier release) is judged by its process, and when that does not tell either, the verb changes nothing without `--force`. When the boot service cannot be disabled (a systemd user unit with no user session, a launchd domain error), the verb exits `1` and says the host comes back at boot; for systemd it first removes the unit's `default.target.wants` link, which needs no user session. `remote-host uninstall` stops the host the same way, then removes the service file and Maestro's own install under `~/.maestro` (`cli/`, `node/`, `npm-cache/`, the launcher and the service wrapper). It keeps `~/.maestro/host.env` (your own settings), any `maestro-cli` Maestro did not install (named in the output), and the host's data directory. A service file that cannot be removed fails the verb and leaves the service disabled. `--purge-data` removes the data directory too; it is refused while the host holds an agent, even with `--force`, while the directory's store holds any agent (it reads the store itself, so agents the list hides, such as stored Pianola agents, count), when the directory is or holds `~/.maestro` or `host.env`, and when the Maestro desktop app on that machine uses the same directory. The store is read again in the same step that removes the directory. Once either verb stops or removes something, it turns the remote's Federation switch off (`federation: false`), because automatic Federation would otherwise start the host again and register its service again; turn it back on with `update-ssh-remote <id> --federation on`. A verb that fails part way after the host stopped or its service was disabled still turns the switch off. `--purge-data` that the last check on the remote turned down (an agent appeared while the host stopped) exits `1`. On a remote where the Maestro desktop app is the host, both verbs say so and change nothing: quit the app there to stop it. Both work on a remote whose Federation is off, since undoing Maestro's setup is what such a remote's owner asks for, and so does `remote-host status`, so you can check what a stop left.

```bash
maestro-cli remote-host stop build-box
maestro-cli remote-host uninstall build-box --json
```

### Agents on a Peer

A peer is an SSH remote that runs a `maestro-cli host` (and has not opted out of Federation). Its peer name is the remote's name, or the remote's ID when two remotes share a name. `list agents --peer <name>` reads the agents from that host over the SSH forward and prints them with the peer name beside each row. Each ID line reads `peer:agent-id`, the form other verbs take as a target. `list agents --all-peers` prints the local agents, then the agents on every enabled SSH remote that has not opted out of Federation. It visits the peers one after another, never at the same time. With `--json` each row has a `peer` field: the peer name, or `null` for a local agent in an `--all-peers` list.

The host is the only record of its agents: Maestro reads them fresh every time and never writes them to the local agent store. A peer that cannot be reached is an error that names the fix (`maestro-cli remote-host start <peer>` when no host runs). `--all-peers` lists the peers it reaches first, then reports each peer it could not reach on stderr and exits with that failure's code (`3` when a host is down). Neither flag combines with `--group`, which filters local agents.

These verbs take a `peer:agent` target (an agent ID, ID prefix, or name after the first colon) and act on the host's agent. Each prints what it prints for a local agent, plus a `peer` field in its JSON:

```bash
maestro-cli show agent build-box:docs --json        # the host's record, its tabs, stats, and recent history
maestro-cli send build-box:docs "Summarize the open PRs"
maestro-cli send build-box:docs "Plan the refactor" --model sonnet --read-only   # your choices, this turn only
maestro-cli update-agent build-box:docs --model opus --nudge "Run the tests first"  # every conductor sees it
maestro-cli ask build-box:docs "Which branch is checked out?"
maestro-cli dispatch build-box:docs "Run the release checklist" --new-tab
maestro-cli interrupt build-box:docs
maestro-cli tab new --agent build-box:docs
maestro-cli tab rename <tab-id> "Release" --agent build-box:docs
maestro-cli tab star active --agent build-box:docs
maestro-cli queue list --agent build-box:docs
maestro-cli queue remove <item-id> --agent build-box:docs
```

| Verb                                                                                                                                   | On a peer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `show agent`                                                                                                                           | Reads the agent from the host and lists its tabs with their state. `stats` and `recentHistory` come from the host's History, which includes the project's shared History. Each recent row has a `hostname` when another machine sent it. A host that cannot serve History gives `stats: null`.                                                                                                                                                                                                                                                                                        |
| `send`                                                                                                                                 | Opens a new tab on the host (or the tab that holds `--session`, which must be idle), sends the message, and waits for the turn to end. The host records the turn in its own History. `--model`, `--effort`, `--cyber-access-program` (Codex), `--read-only` and `--no-history` apply to this turn only, as your own choice. `--tab`, `--no-system-prompt`, `--no-synopsis` and the plugin-tool flags are refused (`PEER_UNSUPPORTED_OPTION`).                                                                                                                                         |
| `ask`                                                                                                                                  | Sends the same consult to the host. `--from` names the asker there. `--with-context` forwards a local transcript the host cannot read, so it is refused.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `dispatch`                                                                                                                             | Sends the same message as a local dispatch to the host. `--notify-on-complete`, the `--callback-*` flags and `--routing` are refused, because they name local agents. A lost acknowledgement is `DISPATCH_UNKNOWN`. Reconciliation by dispatch IDs requires durable admission. A hosted agent of this machine, named by its own ID or name rather than `peer:agent`, goes through the desktop app instead, as a local agent does, so `--notify-on-complete` and `--routing` work for it; only while the desktop is not running does it go to the host, where they are refused.        |
| `interrupt`                                                                                                                            | Stops every busy tab of the agent on the host, or the one `--tab` names.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `update-agent`                                                                                                                         | Changes the agent's shared settings on the host, which every conductor then sees: `--model`, `--effort`, `--nudge`, `--new-session-message`, `--custom-path`, `--custom-args`, `--env` / `--clear-env`, `--context-window`, `--token-source`, `--codex-transport`, `--control-mode`, `--cyber-access-program` (Codex, a host on this version or newer), `--bookmark`, `--provider` (a switch, on its own), and `--cwd` (an absolute path on the host). `--group`, the `--ssh-*` flags, `--maestro-p-path`, and provider conversion are refused.                                       |
| `tab new`, `tab rename`, `tab star`, `tab unstar`                                                                                      | With `--agent <peer:agent>`, open, rename, star or unstar a tab of the host's agent. `<tab-id>` is an ID, a unique prefix, or `active`, matched against the host's tabs. `tab new --prompt` is refused: open the tab, then `send`, or use `dispatch`. `tab delete-message <tab-id> <message-id> --agent <peer:agent>` deletes a message you sent and its reply on the host, for every conductor; a headless host refuses it for any provider but Claude Code.                                                                                                                         |
| `queue list`, `queue remove`, `queue hold`, `queue resume`, `queue merge`, `queue steer`, `queue edit`, `queue move`, `queue send-now` | With `--agent <peer:agent>`, read or change the messages waiting in the host's queue for that agent. `queue list` prints the local shape plus `peer`, with `sessionId` set to the `peer:agent` target. A message that already started is `ITEM_NOT_FOUND`, a merge with nothing above it is `NOT_MERGEABLE`, and a steer reports the host's outcome with the local codes, as they are locally. A headless host steers a Claude Code turn that runs through maestro-p and a Codex turn on `codex app-server`; it refuses any other turn with the reason, and the message stays queued. |

`send`, `interrupt`, the tab verbs, and the queue verbs run the same shared action as the desktop's mirrored agent (its composer, Stop, the tab controls beside its tab strip, and its queued cards), so a script and the desktop reach the host the same way. Nothing is queued or retried on this machine. A peer that is down, or a forward that is dead, exits non-zero with a `PEER_*` code (`PEER_HOST_DOWN` exits `3`). If the forward drops while `send` waits, the turn keeps running on the host: `send` exits `3` with `PEER_CONNECTION_LOST`, the tab ID, and the command that shows the tab (`maestro-cli show agent <peer>:<agent>`). A colon target that names a local agent (a name like `Maestro: rc`) stays local.

### Lift an SSH Agent Onto Its Host

`maestro-cli lift <agent>` moves an SSH remote agent onto the `maestro-cli host` on its remote. The provider already ran on that box as the SSH user, so its session files are already there. The host gets an agent with the agent's remote working directory (not its local one), provider, model, effort and arguments, plus every visible tab with its transcript and the same provider session ID, so the next turn resumes the conversation. Queued messages move with it. After the lift, the local agent keeps every tab and transcript, but it is a pointer: `list agents` shows `moved to peer:agent-id`, and every send to it is refused with that target (`AGENT_LIFTED`).

Env vars: every non-secret custom env var moves. Secret ones stay here unless you pass `--with-env`. The variable that selects the provider's config or session directory (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME`) always moves, and the host refuses the agent when that directory does not exist there, because the provider would start a new session instead of resuming.

Before it acts, `lift` prints what moves and what stays. `--json` gives the same plan, and `--dry-run` stops after it. It refuses, and moves nothing, when:

| Refusal                                               | Code                      |
| ----------------------------------------------------- | ------------------------- |
| The agent was already lifted                          | `LIFT_ALREADY_LIFTED`     |
| The agent is not an SSH remote agent                  | `LIFT_NOT_SSH`            |
| Its SSH remote opted out of Federation                | `PEER_FEDERATION_OFF`     |
| Its SSH remote is disabled                            | `LIFT_REMOTE_DISABLED`    |
| A tab is running a turn                               | `LIFT_BUSY`               |
| No host is running on the remote                      | `PEER_HOST_DOWN` (exit 3) |
| A local `maestro-cli host` owns this machine's agents | `LIFT_LOCAL_HOST`         |

When the host's Maestro is an older build that cannot accept a moved agent, `lift` fails with `LIFT_HOST_TOO_OLD` and nothing moves. Update Maestro.app on the remote and relaunch it (or, with no desktop app there, run `maestro-cli remote-host install <remote> --restart --force`), then lift again.

The host's copy is made first. If the local agent cannot then be marked as moved, the host's copy is removed again, so the agent never runs in two places. Hidden consult tabs and queued slash commands stay here. Images in the transcript and on queued messages move as their bytes; only an image whose file is gone from this machine's image store stays behind.

```bash
maestro-cli lift docs --dry-run
maestro-cli lift docs --with-env --json
maestro-cli send build-box:<new-agent-id> "Carry on"
```

The desktop app runs the same lift. Right-click the agent in the Left Bar and choose **Move to Host**, or run **Move to Host** from the command palette. The action shows while the agent's remote takes part in Federation. When the remote runs no host yet, the same action first runs `remote-host install --start` and then shows the lift plan. Either way the plan `--dry-run` prints shows before anything moves, drawn as a summary with a choice to send secret env vars, and **Copy Plan as Text** copies the CLI text. Afterwards the agent's row shows `on <peer>`: click it to open the agent on its host.

### Move a Hosted Agent Back

`maestro-cli unlift <agent>` reverses a lift: the hosted agent becomes an SSH agent again. The host's tabs come back with their transcripts and provider session IDs, so a tab that moved lands on its own local tab and the next turn over SSH resumes the same conversation. A tab started on the host arrives as a new tab. Tabs are never dropped: a local tab the host closed stays. Messages that wait in the host's queue come back into this machine's queue, in their order, and a held message stays held. The host's copy is then removed, unless you pass `--keep-host-copy`. Automatic Federation leaves the agent an SSH agent from then on; **Move to Host** (or `lift`) hosts it again.

| Refusal                               | Code                    |
| ------------------------------------- | ----------------------- |
| The agent is not hosted               | `RETURN_NOT_HOSTED`     |
| The agent has no SSH remote to run on | `RETURN_NO_SSH`         |
| A turn is running on the host         | `RETURN_BUSY`           |
| The local agent could not be restored | `RETURN_RESTORE_FAILED` |

When the host cannot be reached, when it reports a turn running, or when it cannot hand its tabs over, `--offline` moves the agent back with only what this machine kept, and the error names it. A busy refusal names the tab and how long the host says its turn has run: a turn started days ago is often a stale report from a host that needs a restart. Conversations started on the host stay there, and its copy is not removed: remove it on the host when it is back (`maestro-cli remove-agent <id>`).

`maestro-cli unlift --all` moves every agent that is on a host back, one at a time, and reports each one. An agent whose host does not answer stays on its host and is reported; the others still come back. With `--offline`, every agent comes back from this machine's copy without reaching any host.

```bash
maestro-cli unlift docs
maestro-cli unlift docs --offline --json
maestro-cli unlift --all --json
```

The desktop app runs the same steps: right-click a hosted agent and choose **Move Back from Host**, or run it from the command palette. It is offered for every agent on a host, whether hosted agents are on or off. When the host cannot be reached, when it reports a turn running, or when it cannot hand its tabs over, it offers to move the agent back offline.

### One Host Per Data Directory

A data directory has one owner at a time: a lock file (`maestro-runtime.lock`) in the directory says who. `host start` refuses a directory the desktop app or another host already holds, and says which. The desktop app never loads on top of a headless host, because its stores would overwrite the host's writes. It takes the directory over instead:

- **The host is idle:** Maestro stops it and opens. There is nothing to answer.
- **The host is busy:** a window lists the work in flight. **Take over when finished** waits and opens Maestro by itself, the same as `host stop --wait`. **Stop work and take over** ends the work now, the same as `host stop --force`. **Open alongside** opens Maestro and leaves the host running (below). **Leave it running** closes the window and changes nothing.
- **A TUI holds the directory:** the window says so, and Maestro opens once you quit the TUI.

Messages still waiting in the host's queue move to the desktop and run there. For up to a minute while Maestro restarts, `host start` refuses the directory, so nothing takes it in between.

**Open alongside** shows the host's agents in the desktop app as hosted agents, in a **Background Host** group. The host goes on running every turn, and an agent you create goes to the host. To ask for it without the window, start the app with `--attach-host`: on macOS, `open -a Maestro --args --attach-host`. The flag does nothing when no headless host is running.

- **Its own profile:** the app keeps its state in `attached-desktop` inside the data directory. It copies your settings from the host each time it opens. A setting you change while it is open alongside stays in that copy and is replaced the next time.
- **Off while alongside:** Cue, Pianola, Computer History, and the persistent web link. The host does its own work, and nothing runs twice.
- **Not shown:** agents that the host has moved to another computer, and the host's group chats and usage statistics.
- **`maestro-cli` talks to the host,** so commands that open something in the desktop app do not reach this window.
- **Take over later:** choose **Take Over From Background Host** in the command palette or on the **Background Host** group. Maestro restarts and takes the directory over as described above. Messages you typed and did not send stay in the attached profile.

The data directory is resolved the way the desktop app resolves it (under `~/Library/Application Support` on macOS, `$XDG_CONFIG_HOME` or `~/.config` on Linux, `%APPDATA%` on Windows). `--data-dir <path>` or the `MAESTRO_USER_DATA` environment variable points the host somewhere else, and every other `maestro-cli` command honors the same variable, so set it in the environment of the commands that should reach that host. A directory that settings sync through a custom sync path is refused: the lock cannot see another machine writing there.

The host's log is `logs/maestro-host.log` inside the data directory. When `start` fails before the host is ready, it prints the last lines of that log.

### What the Host Does Not Do

The host refuses these in so many words, and nothing is started when it does:

| Request                                                         | Why                                                                             |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `update-agent --provider` or `--migration`                      | Native conversation translation requires the desktop app                        |
| A terminal-mode command                                         | The host has no terminal. Only AI messages can be sent to it                    |
| `dispatch --notify-on-complete`                                 | The host cannot arm a completion callback. Dispatch without it and poll the tab |
| `dispatch --held`                                               | The host's queue would run the message as soon as the agent is free             |
| Auto Run for an agent on an SSH remote                          | Runs on the desktop for now                                                     |
| `auto-run --worktree`, and Cue Auto Runs that target a worktree | The desktop app creates the worktree and its branch                             |
| `auto-run --save-as`                                            | Playbooks are saved by the desktop app                                          |
| `auto-run` without `--launch`                                   | The host has no Auto Run panel to fill                                          |

Commands that drive the desktop's window, such as opening a file or a browser tab, focusing an agent or tab, or raising a toast, fail with "The headless Maestro host (`maestro-cli host`) does not support the '...' command".

### Installing on a Machine With No Desktop

The host is the CLI bundle, run with Node.js. For a machine you reach over SSH, `maestro-cli remote-host install <ssh-remote>` (above) does all of this from your laptop. By hand, on a machine without the Maestro app:

- **Node.js 22 or newer.**
- **The CLI bundle with its prompts**: copy `maestro-cli.js` together with the `prompts/core` directory beside it. Without the prompts the host refuses to start, because a turn would have no Maestro system prompt and an Auto Run could not run.
- **`better-sqlite3` built for that Node**, installed next to the bundle: `npm install --prefix <dir of maestro-cli.js> better-sqlite3`. The host records usage and Cue history in SQLite.
- **The provider CLIs** your agents use (Claude Code, Codex, OpenCode, and so on), on the host's `PATH`.

To keep the host running across reboots, have your service manager run `maestro-cli host start --foreground` (with `--data-dir` if the directory is not the default) and stop it with SIGTERM, which drains as described above. [Run the Host as a Service](#run-the-host-as-a-service) has the unit files.

### Automatic Federation from the CLI

With **Run hosted agents on their host** and **Move SSH agents to their host automatically** on (both off by default), the desktop app keeps Federation hosts running, installs hosts, and moves SSH agents onto them by itself ([how it decides](/federation#automatic-moves-and-their-sanity-checks)). Two verbs show and drive it:

```bash
maestro-cli federation auto            # every remote and SSH agent, its state, and what needs you
maestro-cli federation auto run        # run a pass now (Run Now in Settings > SSH Hosts)
maestro-cli settings set federationHostedAgents true    # turn hosted agents on first (off by default)
maestro-cli settings set federationAutoMove true        # then automatic moves (off by default)
```

Both print each remote's state (`ready`, `setting-up`, `waiting`, `blocked`) with its service, and each SSH agent's state (`moved`, `pending`, `waiting`, `blocked`, `manual`) with its reason. Anything `blocked` carries a `To fix:` line. Both exit `1` when something needs a person: a `blocked` remote or agent, or a running host whose service still needs one step (lingering off, or a service that failed to register). A remote that can never have a service (Windows, Linux without a user session, a Mac with Maestro.app) shows its workaround as a note and does not make them exit `1`. `--json` prints the same snapshot. They need the desktop app: a headless host mirrors no peers.

With hosted agents off, the desktop brings every agent an earlier release moved onto a host back at launch, with no question. `federation auto` then reports that run under **Moved back from a host this launch**, with the same text as the notice the desktop shows: each agent that came home, and for one that came back with only this machine's copy, what may be missing and where it still is (`comeHome` in `--json`). An agent still on its host makes it exit `1`.

### Hosted agents in the Left Bar

Your Left Bar shows the hosted agents you moved from this machine and the ones you added. A host's other agents stay out of it until you add them, the same as **Add Hosted Agent** in the desktop app:

```bash
maestro-cli federation agents                                # every agent your hosts run, and which ones you added
maestro-cli federation agents --peer build-box --not-added   # one host, only the ones not in the Left Bar
maestro-cli federation add build-box:docs --group Research   # add one: agent id, id prefix, or name
maestro-cli remove-agent <local-agent-id>                    # remove the row; the host keeps its agent
```

`add` refuses an agent the Left Bar shows already, and `--background` leaves the selection where it is. The row takes the host agent's name and settings; renaming it later renames the agent on the host, as for any hosted agent. Both verbs need the desktop app.

### Settings of hosted agents

A hosted agent's settings live on its host ([how they sync](/federation#settings-of-a-hosted-agent)). When this machine and the host both changed a setting, the desktop waits for you to choose. Two verbs show and settle those choices, the same ones the **Federation Settings Conflicts** modal offers:

```bash
maestro-cli federation conflicts                                        # each hosted agent's waiting settings, both values
maestro-cli federation resolve build-box:docs nudgeMessage --take host  # keep the host's value
maestro-cli federation resolve build-box:docs customModel --take local  # send this machine's value
maestro-cli federation resolve build-box:docs nudgeMessage --value "Run the tests first. Keep diffs small."  # a merged text
```

`conflicts` exits `1` while any setting waits, and `--json` prints the list. The field names are the IDs `conflicts` prints (`nudgeMessage`, `customModel`, `env:NAME`, ...). `--value` takes free-text fields only: the nudge message, new session message, and custom arguments. Both need the desktop app.

`send <peer:agent>` takes your own choices for one turn: `--model`, `--effort`, `--cyber-access-program` (Codex), `--read-only`, and `--no-history`. They are never saved on the host, so other conductors keep theirs, the same as the chips in the hosted agent's composer.

## Run the Host as a Service

`maestro-cli host start` detaches, but nothing starts it again after a reboot or a crash. A service manager does both. For a host you set up from a laptop, `remote-host install` (and the desktop's automatic Federation) installs the service for you; see [Federation durability](/federation#durability). The files below are for a host you set up by hand: copy the one for your platform and change the paths.

**Run the service as the user your SSH agents run as.** The host and the SSH agents then share one home directory, so the host reads the same provider logins and session files. A host that runs as another user cannot resume the provider sessions of an agent lifted onto it. This is not the `maestro` system user that the [server bundle](/maestro-cue-server) creates for a dedicated Cue engine: that user is for an engine that owns its whole machine, and an SSH agent you start does not run as it.

The service manager starts the host with a small environment, not your login shell's. Put the directories of the provider CLIs your agents use (Claude Code, Codex, and so on) on the service's `PATH`, as both files below do. Run `command -v claude` (or the CLI you use) in your own shell to find them.

Do not run the service on a data directory the desktop app also opens. While the desktop app holds the directory, the host refuses to start, and the service manager starts it again and again.

### systemd (Linux)

Save this as `~/.config/systemd/user/maestro-host.service`. `ExecStart` takes the absolute path of your `maestro-cli` wrapper (`command -v maestro-cli` prints it; `%h` is your home directory):

```ini
[Unit]
Description=Maestro headless host
After=network-online.target

[Service]
Type=simple
ExecStart=%h/.local/bin/maestro-cli host start --foreground
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
Restart=on-failure
RestartSec=10
# Keep --stop-grace (30 s by default) below this, with a few seconds to spare
TimeoutStopSec=90

[Install]
WantedBy=default.target
```

Then enable it, and turn on lingering so the host keeps running after you log out and starts at boot before anyone logs in:

```bash
systemctl --user daemon-reload
systemctl --user enable --now maestro-host
loginctl enable-linger "$USER"

systemctl --user status maestro-host
journalctl --user -u maestro-host
```

Without lingering, systemd-logind stops your user's services, the host with them, when your last session ends. `host start` and `host status` warn when lingering is off for your user (`linger: false` in `--json`), and `remote-host status` passes that warning through to the laptop.

### launchd (macOS)

Save this as `~/Library/LaunchAgents/sh.maestro.host.plist`. It runs the CLI under the app's own executable, the same command the wrapper runs:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>sh.maestro.host</string>
	<key>ProgramArguments</key>
	<array>
		<string>/Applications/Maestro.app/Contents/MacOS/Maestro</string>
		<string>/Applications/Maestro.app/Contents/Resources/maestro-cli.js</string>
		<string>host</string>
		<string>start</string>
		<string>--foreground</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>ELECTRON_RUN_AS_NODE</key>
		<string>1</string>
		<key>PATH</key>
		<string>/Users/you/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<!-- Seconds launchd waits after SIGTERM before SIGKILL (default 20). Keep above stop-grace -->
	<key>ExitTimeOut</key>
	<integer>40</integer>
</dict>
</plist>
```

Replace `/Users/you` with your home directory: launchd does not expand `~` or `$HOME`. `KeepAlive` with `SuccessfulExit` set to false starts the host again when it exits with an error, and leaves it stopped after a clean stop. Load it, and check it:

```bash
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/sh.maestro.host.plist
launchctl print "gui/$(id -u)/sh.maestro.host"

# Stop it (SIGTERM, which drains) and unload it
launchctl bootout "gui/$(id -u)/sh.maestro.host"
```

A LaunchAgent runs while you are logged in to the Mac. On a Mac mini host, turn on automatic login so the host starts after a reboot. The host keeps the Mac awake while work is in flight (see `--no-prevent-sleep` under [`host start`](#host-start)).

## Cue Automation

Interact with Maestro Cue subscriptions directly from the command line.

### Listing Subscriptions

List all Cue subscriptions across all agents:

```bash
maestro-cli cue list

# JSON output (for scripting)
maestro-cli cue list --json
```

Shows each subscription's name, event type, agent, enabled status, and last trigger time.

### Engine Status

```bash
maestro-cli cue status

# JSON output: {"enabled": true, "leaseBlockedReason": null}
maestro-cli cue status --json
```

Prints `Cue engine: running`, `Cue engine: stopped`, or `Cue engine: blocked (<reason>)`. Only one Cue engine runs per data directory. `blocked` means another Maestro window or a [standalone engine](./maestro-cue-server) holds it, and this window takes over when that process stops. `cue list` prints the same reason as a warning. The command needs the desktop app and exits `3` (`MAESTRO_NOT_RUNNING` with `--json`) when it cannot reach it, like every other verb that needs the app.

### Recent Runs

```bash
# The 20 newest runs across every agent
maestro-cli cue activity

# One agent's 5 newest, as JSON
maestro-cli cue activity --agent <agent-id> --limit 5 --json
```

Each line is a run's start time, status (`running`, `completed`, `failed`), subscription, event type, and duration (or how long a running one has run so far).

### Turning a Subscription On or Off

```bash
maestro-cli cue disable nightly-report
maestro-cli cue enable nightly-report --agent <agent-id>
```

This writes the subscription's `enabled` flag into its cue.yaml, as the switch on the Cue dashboard does. Pass `--agent`, or the full id from `cue list --json`, when two agents share the name.

### Where the Answer Comes From

`cue list`, `cue activity`, `cue enable`, and `cue disable` ask whatever serves the data directory (`--data-dir`, or `MAESTRO_USER_DATA`, or the platform default):

| Serving the data directory                                                                                      | `cue list` / `cue activity`                                                                                                                                                                                    | `cue enable` / `cue disable`                 |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| The desktop app                                                                                                 | The app's engine answers (run output included under `--json`)                                                                                                                                                  | The app's engine writes it                   |
| `maestro-cli host`, running Cue                                                                                 | The host's engine answers, the same rows the desktop shows (run output included under `--json`)                                                                                                                | The host's engine writes it                  |
| `maestro-cli host`, not running Cue (another engine holds the Cue lock, or Cue did not start), or an older host | Read from each agent's cue.yaml and from `cue.db`. A run in flight in another engine still reads `running`. Run output is not included even under `--json`, and a line on stderr says where the list came from | Refused, with the reason and what to do      |
| Nothing (`cue activity` only)                                                                                   | Read from `cue.db`, with the same stderr note. `cue list` reports that the app is not running (exit 3)                                                                                                         | Reports that the app is not running (exit 3) |

A host draining after SIGTERM or SIGINT keeps answering reads (`cue list` and `cue activity`) and refuses `cue enable`, `cue disable`, and `cue trigger` until its Cue runs have finished. `host stop` (any form) unpublishes first, so from then on reads fall back as if no host were running (`cue list` reports exit 3, `cue activity` reads `cue.db`). If another engine takes the Cue lock over from a host, the host stops answering for Cue, so reads come from disk and a refused change names the engine that now holds the lock.

An older desktop build that does not know a command, or a peer that does not answer in time, is still reported as an error (exit 4 or 5): the CLI never covers a real failure with figures from disk. With Maestro Cue switched off in Encore Features every `cue` verb except `cue engine stop` is refused before it asks anyone (`cue engine stop` remains available so an existing standalone runner can be stopped). `cue pipeline` manages the desktop Pipeline Graph layout and is not served by a host; beside one it says so and points at cue.yaml.

### Scheduling Tasks

`cue schedule` is the command surface for anything time-driven: a one-shot reminder, a daily job, or a repeating check. It writes straight to the agent's `.maestro/cue.yaml`, so it works with the desktop app closed, and everything it creates shows up in the app under **Maestro Cue → Scheduled Tasks** (`maestro-cli open cue --tab scheduled`).

```bash
# One-shot, relative
maestro-cli cue schedule --in 20m --agent "Cyber Stocks" --prompt "Check the deploy status."

# One-shot, absolute (local wall clock or ISO-8601 with an offset)
maestro-cli cue schedule --at "2026-08-20 16:00" --agent Pedsidian --notify --sticky --message "Push the rc branch"

# Every weekday at 9am
maestro-cli cue schedule --daily-at 09:00 --days mon,tue,wed,thu,fri --agent Pedsidian --prompt "Draft the standup notes."

# Twice a day, every day
maestro-cli cue schedule --daily-at 09:00,17:30 --agent Neema --prompt "Sweep the inbox."

# Every 30 minutes
maestro-cli cue schedule --every 30m --agent "ODIN Market" --prompt "Poll the market feed."

# Into an existing conversation: an agent scheduling its own follow-up from its tab
maestro-cli cue schedule --at "2026-11-11 15:00" --here --prompt "Find more candidates."

# Into a named tab of an agent
maestro-cli cue schedule --in 1d --agent Pedsidian --tab 810dda7e --prompt "Check the draft again."
```

By default a scheduled prompt runs as its own detached Cue turn, and its output lands in History and `cue activity`, not in any tab. `--tab` (or `--here`, for the tab the command runs from) delivers it into that tab instead, the same as `dispatch --tab --queue`: it waits behind a busy turn, the reply marks the tab unread, and the view never moves. If the tab was closed by the time the task fires, the prompt goes to a new tab of the agent and a toast says so. The tab keeps its own model, so `--tier`, `--model`, and `--effort` are refused with it.

Inspect and edit what is scheduled:

```bash
# Everything, across every agent
maestro-cli cue schedule --list

# Only the repeating daily jobs, as JSON
maestro-cli cue schedule --list --kind daily --json

# Move a task's fire time (pass the timing flag that matches its kind)
maestro-cli cue schedule --reschedule standup --daily-at 09:15

# Stop it firing without deleting it, then bring it back
maestro-cli cue schedule --pause standup
maestro-cli cue schedule --resume standup

# Delete it
maestro-cli cue schedule --cancel standup
```

| Flag                             | Description                                                              |
| -------------------------------- | ------------------------------------------------------------------------ |
| `--in <duration>`                | One-shot, relative (`30s`, `20m`, `2h`, `1d`)                            |
| `--at <timestamp>`               | One-shot, absolute (ISO-8601 with offset, or `"YYYY-MM-DD HH:MM"` local) |
| `--daily-at <times>`             | Repeating at `HH:MM` times, comma separated                              |
| `--days <days>`                  | Restrict `--daily-at` to certain days (`mon,tue,...`)                    |
| `--every <duration>`             | Repeating on an interval (1 minute to 7 days)                            |
| `--list`                         | List scheduled tasks across agents                                       |
| `--kind <kind>`                  | Filter `--list`: `once`, `daily`, `interval`, `all`                      |
| `--reschedule <name>`            | Change when an existing task fires                                       |
| `--pause` / `--resume`           | Flip `enabled` without deleting the task                                 |
| `--cancel <name>`                | Delete a task                                                            |
| `-a, --agent <id-or-name>`       | Target agent (required when creating; scopes the other modes)            |
| `-p, --prompt <text>`            | Prompt to send when the task fires                                       |
| `--tab <tab-id>`                 | Deliver the prompt into this AI tab of `--agent` (id or unique prefix)   |
| `--here`                         | Deliver into the AI tab this command runs from; `--agent` defaults to it |
| `--notify` / `--sticky`          | Also raise a toast; `--sticky` keeps it up until dismissed               |
| `-m, --message <text>`           | Toast body (defaults to the label, then the prompt)                      |
| `-n, --name <name>`              | Custom subscription name (auto-generated when omitted)                   |
| `-l, --label <text>`             | Human-readable label shown in the app                                    |
| `--pipeline <name>`              | Pipeline to file the task under (default: `Tasks`)                       |
| `--grace-minutes <n>`            | One-shot only: how late a missed fire may still run (default 360)        |
| `--keep-on-failure`              | One-shot only: keep the task on disk after a failed run                  |
| `--tier <level>`                 | Model tier for the prompt run: `low`, `medium`, `high`                   |
| `--model <id>`                   | Exact model id for the prompt run (instead of `--tier`)                  |
| `--effort <level>`               | Effort for the prompt run: `low`, `medium`, `high`                       |
| `--gate <condition>`             | Only run when the Cue gate model says the fire meets this condition      |
| `--gate-on-unavailable <policy>` | With `--gate`, when no model can answer: `run` (default) or `skip`       |
| `--json`                         | Output as JSON (for scripting)                                           |

Notes:

- `--in`, `--at`, `--daily-at`, and `--every` are mutually exclusive: a task fires once, on a daily clock, or on an interval.
- A task with both `--prompt` and `--notify` becomes two subscriptions sharing one fire time (`<name>-prompt` and `<name>-notify`).
- `--agent` is a hard scope on `--cancel`, `--reschedule`, `--pause`, and `--resume`. When one name exists on two agents the command refuses to guess and lists the candidates.
- One-shot tasks delete themselves from the YAML after they fire. Repeating tasks stay until you cancel them.
- `--tier`, `--model`, and `--effort` apply to the prompt run and need `--prompt`. To change them on a task that already exists, use `cue model` below.
- `--gate` writes the same gate `cue gate` edits; see [Gating and Screening a Subscription](#gating-and-screening-a-subscription).

### Setting a Subscription's Model

`cue model` shows or changes the model one Cue subscription runs on: a model tier or an exact model, plus an effort level. It works on any subscription that runs an agent, including scheduled tasks and pipeline steps, and it is the CLI twin of the **Model** and **Effort** selectors on a Pipeline Graph agent node and in the Scheduled Tasks form. Like `cue schedule`, it edits the agent's `.maestro/cue.yaml` directly, so it works with the desktop app closed.

```bash
# Show the current choice and what it resolves to for that agent's provider
maestro-cli cue model nightly-review

# Run a step on the provider's top model at low effort
maestro-cli cue model nightly-review --tier high --effort low

# Pin an exact model id, passed to the agent as-is
maestro-cli cue model triage --model gpt-5.5-codex

# Go back to the agent's own model and effort
maestro-cli cue model nightly-review --clear-model --clear-effort
```

| Flag                       | Description                                                       |
| -------------------------- | ----------------------------------------------------------------- |
| `--tier <level>`           | Model tier: `low`, `medium`, `high`, mapped per provider          |
| `--model <id>`             | Exact model id, passed to the agent as-is                         |
| `--effort <level>`         | Effort: `low`, `medium`, `high`, mapped to the provider's ladder  |
| `--clear-model`            | Remove the tier or model and use the agent's own model            |
| `--clear-effort`           | Remove the effort and use the agent's own effort                  |
| `-a, --agent <id-or-name>` | Scope to one agent (required when the name exists on two)         |
| `--json`                   | Output as JSON (for scripting)                                    |
| `--data-dir <path>`        | Read agents from this Maestro data directory (must already exist) |

Notes:

- On a server, pass `--data-dir` (or set `MAESTRO_USER_DATA`) so the command reads the same agents the Cue engine runs. A running engine picks the edited `cue.yaml` up on its own.
- With no setting flag the command only reads. Its output names the stored choice and the model and effort the run resolves to.
- `--tier` and `--model` are two spellings of one choice. Setting one removes the other.
- `--model auto` writes `model: auto`, which opts the subscription's runs into [model routing](/local-models#model-routing-and-auto): the router picks the tier per run, and the subscription's `effort` still wins.
- When the agent's provider cannot honor a tier or an effort, the command still saves it and prints a warning. The run then uses the agent's own value.
- Subscriptions with `action: command` or `action: notify` run no agent, so the command refuses to set a model on them.

### Gating and Screening a Subscription

`cue gate` and `cue screen` are the CLI half of the **Gate (optional)** and **Prompt-injection screen** fields on a trigger in the pipeline editor. The gate is a plain-language condition the **Cue gate** task checks before an event starts a run. The screen scores the untrusted text a subscription substitutes (a comment, an issue body, a webhook payload) with the **Prompt-injection screen** task. Assign a model to each in **Settings -> Models -> System One** (`maestro-cli models assign cue-gate <source>`, `maestro-cli models assign injection-screen <source>`). The concepts are in [Gating with a local model](./maestro-cue-advanced#gating-with-a-local-model) and [Screening for prompt injection](./maestro-cue-advanced#screening-for-prompt-injection).

```bash
# Show the gate, set it, change only its policy, or remove it
maestro-cli cue gate "PR opened"
maestro-cli cue gate "PR opened" --set "The PR touches the auth module"
maestro-cli cue gate "PR opened" --on-unavailable skip
maestro-cli cue gate "PR opened" --clear

# Show the screen, always screen at a stricter score, or go back to automatic
maestro-cli cue screen "PR opened"
maestro-cli cue screen "PR opened" --mode on --threshold 0.9
maestro-cli cue screen "PR opened" --mode auto
```

| Verb         | Flag                        | Description                                                                                       |
| ------------ | --------------------------- | ------------------------------------------------------------------------------------------------- |
| `cue gate`   | `--set <condition>`         | Set the gate: a condition the event must meet, in plain language (at most 1000 characters)        |
| `cue gate`   | `--on-unavailable <policy>` | When no model can answer: `run` (start the run and warn; default) or `skip`                       |
| `cue gate`   | `--clear`                   | Remove the gate (cannot be combined with `--set` or `--on-unavailable`)                           |
| `cue screen` | `--mode <mode>`             | `on` (always screen), `off` (never), or `auto` (screen commands that use untrusted text; default) |
| `cue screen` | `--threshold <score>`       | Block at or above this score, above 0 and at most 1 (default 0.8); refused with `--mode off`      |
| both         | `-a, --agent <id>`          | Disambiguate a name several agents share                                                          |
| both         | `--json`                    | Output as JSON (for scripting)                                                                    |

Notes:

- With no flag, each verb only reads. A write changes only what you pass, and lands on every subscription of the same trigger (a trigger that fans out is several subscriptions); the output names each one it changed.
- After a write, the output says when the task cannot answer yet, and what then happens to every event until it can.
- Both verbs need the desktop app.
- `--on-unavailable` alone needs a gate already set; otherwise pass `--set` too.

### Triggering a Subscription

Manually trigger a Cue subscription by name, bypassing its normal event conditions.

A subscription in a pipeline fires together with its siblings: every subscription in the same pipeline whose trigger settings (event, schedule, interval, filter, and so on) are identical to its own. That is what a real tick does, since the pipeline editor writes a fan-out to several targets as one subscription per target, each repeating the trigger. To fire one subscription alone, give it a pipeline of its own or trigger settings that differ from the others'. A chain step (`agent.completed`), a subscription with no pipeline, and a trigger with `--prompt` fire only the named subscription.

```bash
# Trigger a subscription
maestro-cli cue trigger <subscription-name>

# Trigger with a custom prompt (overrides the configured prompt)
maestro-cli cue trigger <subscription-name> --prompt "Deploy to staging only"

# JSON output (for scripting)
maestro-cli cue trigger <subscription-name> --json
```

| Flag                     | Description                                                          |
| ------------------------ | -------------------------------------------------------------------- |
| `-p, --prompt <text>`    | Override the subscription's configured prompt                        |
| `--source-agent-id <id>` | Identify the originating agent (populates `{{CUE_SOURCE_AGENT_ID}}`) |
| `--json`                 | Output as JSON (for scripting and CI/CD integration)                 |

The `--prompt` flag is especially useful for `cli.trigger` subscriptions, where the prompt text is available in the subscription's template as `{{CUE_CLI_PROMPT}}`.

**Examples:**

```bash
# Trigger a review pipeline after finishing work
maestro-cli cue trigger "code-review" --prompt "Review the changes in the auth module"

# Trigger a deploy from CI
maestro-cli cue trigger "deploy" --prompt "Deploy commit abc123 to production" --json

# Re-run a failed automation
maestro-cli cue trigger "lint-on-save"
```

A safety rule can refuse the trigger. The command then exits with code `6` and names the rule. Add `--acknowledge-risk <policy-id>` or `--override <policy-id=value>` (with `--scope`, `--ttl`, `--reason`, and `--confirm-phrase` as the rule needs) to approve it in one step. `cue schedule`, `cue settings set`, `bundle import`, and `cue engine start` take the same flags. `--force` never approves a safety rule.

### Safety Rules

```bash
maestro-cli cue policy preset get              # strict, balanced, power-user, or custom
maestro-cli cue policy list --tier 3           # the rules of one tier
maestro-cli cue policy escalations             # held runs that wait for a decision
maestro-cli cue quarantine list                # events the prompt-injection screen stopped
maestro-cli cue settings get                   # merged global Cue settings, safety limits included
```

`cue policy` manages presets, rules, overrides (waivers), held runs, and the audit trail. `cue quarantine` lists, allows once, and dismisses the events a prompt-injection screen stopped, and `cue quarantine status` says which screen is in force (`cue susfactor` still works as the old name). `cue settings` reads and sets global Cue settings. `cue settings set --injection-second-opinion true` asks System One about a flagged text before the run is stopped (see [Second opinion](./maestro-cue-safety#second-opinion)). See [Cue Safety and Limits](./maestro-cue-safety#from-the-cli) for every subcommand and the inline approval flags.

## Director's Notes

Director's Notes is an Encore feature (`encoreFeatures.directorNotes`) that builds a unified history view across every agent in your fleet, plus an AI-generated synopsis of recent activity.

```bash
# Show recent unified history (last N days, default 7)
maestro-cli director-notes history -d 3

# Limit to user-initiated entries only
maestro-cli director-notes history --filter user -l 50

# Search the whole lookback window (same match as the app's search box)
maestro-cli director-notes history --search persona -d 30

# Only the agents in these Left Bar groups (name or ID, or "ungrouped")
maestro-cli director-notes history --group infra research

# Markdown output for piping into a doc
maestro-cli director-notes history -f markdown -d 1

# AI synopsis of the past day (requires the desktop app running)
maestro-cli director-notes synopsis -d 1
maestro-cli director-notes synopsis --json
```

The history includes what each [hosted agent](./federation) recorded on its host. A host that does not answer is named on stderr, or in `unreadHosts` with `--json`, and only the entries recorded on this computer are listed for its agents.

| Subcommand | Flag                  | Description                                                                                   |
| ---------- | --------------------- | --------------------------------------------------------------------------------------------- |
| both       | `-d, --days <n>`      | Lookback period in days (defaults to the app's Director's Notes setting)                      |
| both       | `-f, --format <type>` | Output format: `json`, `markdown`, `text` (default `text`)                                    |
| both       | `--json`              | Shorthand for `--format json`                                                                 |
| `history`  | `--filter <type>`     | Filter by entry type: `auto`, `user`, `cue`, `agent`                                          |
| `history`  | `-l, --limit <n>`     | Maximum entries to show (default 100)                                                         |
| `history`  | `-s, --search <text>` | Only entries whose summary, response, tab name, agent name, or sender match, case-insensitive |

`synopsis` requires the desktop app to be running; `history` reads from disk and works offline. If `encoreFeatures.directorNotes` is disabled, enable it first with `maestro-cli settings set encoreFeatures.directorNotes true`.

The provider follows the app's Director's Notes setting. By default that is "use the first available provider", so the desktop picks an installed agent when the run starts and `--json` reports which one actually ran. Pin it with `maestro-cli settings set directorNotesSettings.autoSelectProvider false`.

To have a local model write it instead, run `maestro-cli settings set directorNotesSettings.source local` and choose the model with `maestro-cli models assign directors-notes <source>` (a downloaded model, the Maestro model server, Ollama, LM Studio, or another endpoint). Then `--json` reports `provider: "local-model"` and `writtenBy` names the model that wrote it. `directorNotesSettings.source agent` switches back.

## Maestro Crew

When the [Maestro Crew](./crew) Encore Feature is on, `maestro-cli crew` reaches everything in Crew HQ: setup and validation, the Live Stage and its UML diagrams, persona dossiers and spotlights, the Watercooler, pushbacks, Rigor and Autonomy, the token meter, analytics, exports, Model Efficacy, and community persona packs. When the feature is off, `crew` is hidden from `--help` and refuses to run. Enable it with `maestro-cli encore enable crew`.

```bash
maestro-cli crew status                      # readiness and VV totals
maestro-cli crew setup status --json         # read-only setup check
maestro-cli crew tasks --active-only         # running FlashMob tasks
maestro-cli crew models --horizon 1m         # Model Efficacy summary
maestro-cli crew flashmob-config get         # turn cap, auto-update, writing style
maestro-cli crew settings set sanitizedShareMode true
maestro-cli crew chaos-drill                 # security self-test (app running or closed)
maestro-cli open crew --tab roster --persona edgelord
```

Commands go through the desktop app when it runs, and run on their own when it is closed. Calls made by an agent cannot change Crew state (`POLICY_DENIED`). The full command list, with examples, is in [Maestro Crew: CLI Reference](./crew#cli-reference-maestro-cli-crew).

## Publishing Session Transcripts to Gists

Publish an agent's session transcript to a GitHub gist so you can share it with collaborators or attach it to a bug report. Routes through the running Maestro desktop app (which holds the live transcript) and uses the user's authenticated `gh` CLI under the hood.

```bash
# Create a private gist (default)
maestro-cli gist create <agent-id>

# Add a description
maestro-cli gist create <agent-id> -d "Auth refactor pairing session"

# Make it public
maestro-cli gist create <agent-id> --public -d "Repro for issue #1234"

# Publish one provider session instead of the agent's open tabs
maestro-cli gist create <agent-id> --session <session-id>
```

| Flag                       | Description                                                                                        | Default                      |
| -------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------- |
| `-d, --description <text>` | Gist description                                                                                   | -                            |
| `-p, --public`             | Create a public gist (default private)                                                             | private                      |
| `-s, --session <id>`       | Publish one provider session's transcript instead of the open tabs                                 | the agent tabs               |
| `--allow-secrets`          | Publish even when the [secret screen](/local-models#the-secret-screen) finds a possible credential | refuse and list them, masked |

Output is JSON with the gist URL on success:

```json
{ "success": true, "agentId": "a1b2c3d4-...", "gistUrl": "https://gist.github.com/..." }
```

### Publishing a headless session

Without `--session`, `gist create` publishes the transcripts of the agent's **open AI tabs** in the desktop app. Headless callers (chat bridges, playbooks, Cue pipelines, CI) run their conversations with `maestro-cli send -s <session-id>` and have no tab, so for them that publishes an unrelated conversation - and a gist is readable by anyone holding the URL.

Pass the same session id you sent with:

```bash
SESSION=$(maestro-cli send <agent-id> "..." | jq -r .sessionId)
maestro-cli send <agent-id> "follow-up" -s "$SESSION"
maestro-cli gist create <agent-id> --session "$SESSION"
```

The desktop app publishes that session and nothing else: it uses the open tab holding the session when there is one, otherwise it reads the provider's stored transcript (SSH remotes included). If the session cannot be found it fails with `GIST_CREATE_FAILED` rather than falling back to the open tabs. The response echoes `agentSessionId` so you can confirm what was published.

Requires the Maestro desktop app to be running and `gh` to be authenticated (`gh auth login`). Error codes: `AGENT_NOT_FOUND`, `INVALID_SESSION`, `MAESTRO_NOT_RUNNING`, `CALLER_RUN_UNAVAILABLE`, `GIST_CREATE_FAILED`.

## Scheduling with Cron

```bash
# Run a playbook every hour (use --json for log parsing)
0 * * * * /usr/local/bin/maestro-cli playbook <playbook-id> --json >> /var/log/maestro.jsonl 2>&1
```

## Agent Integration

Maestro agents are automatically informed about `maestro-cli` through the system prompt. Each agent receives the platform-appropriate CLI invocation command via the `{{MAESTRO_CLI_PATH}}` template variable, which resolves to the full `node "/path/to/maestro-cli.js"` command for the current OS. That form runs on whatever `node` is on the agent's `PATH`, which is enough for every command that talks to the running app or host. The Cue commands that open `cue.db` themselves (`cue engine`, `host start`, and `cue activity` when neither the app nor the host answers for Cue) need the app's runtime when using the bundled Electron-built SQLite module, or Node with a compatible `better-sqlite3` build as described under [Installing on a Machine With No Desktop](#installing-on-a-machine-with-no-desktop).

This means agents can:

- **Read settings** to understand the current Maestro configuration
- **Change settings** on behalf of the user (e.g., "switch to the nord theme", "increase font size")
- **Manage agent configs** (e.g., "set the Codex context window to 128000")
- **List resources** like agents, groups, and playbooks
- **Open files** in the Maestro file preview tab
- **Refresh the file tree** after creating or modifying files
- **Configure and launch auto-runs** with documents they create
- **Send messages** to other agents for inter-agent coordination
- **Discover Cue subscriptions** with `cue list` and **trigger automation pipelines** with `cue trigger`

When a user asks an agent to change a Maestro setting, the agent can use the CLI directly rather than instructing the user to navigate the settings modal. Changes take effect instantly.

The system prompt instructs agents to use `settings list -v` to discover available settings with descriptions, giving them full context to reason about configuration changes.

## Requirements

- At least one AI agent CLI must be installed and in PATH (Claude Code, Codex, or OpenCode)
- Maestro config files must exist (created automatically when you use the GUI)
