---
title: CLI Reference
description: Every maestro-cli command, argument, and option, generated from the live command tree.
icon: book
---

# maestro-cli Command Reference

> Generated from the CLI command tree by `maestro-cli reference`. Do not edit by hand - run `npm run gen:cli-reference` to refresh.

## `maestro-cli lite`

Control a running isolated Maestro Lite client through its native connection actions (JSON output)

| Option               | Description                                                                       | Default |
| -------------------- | --------------------------------------------------------------------------------- | ------- |
| `--user-data <path>` | Final isolated Lite user-data directory (same as Maestro --lite --lite-user-data) | -       |
| `--json`             | Output JSON (Lite controls always return JSON)                                    | -       |

## `maestro-cli lite profile`

Read and manage local Lite connection profiles through the running client

## `maestro-cli lite profile list`

Read saved Lite profiles and current connection state

| Option   | Description | Default |
| -------- | ----------- | ------- |
| `--json` | Output JSON | -       |

```bash
maestro-cli lite profile list --json
```

## `maestro-cli lite profile read <id>`

Read one saved profile, including validated host identity

| Option   | Description | Default |
| -------- | ----------- | ------- |
| `--json` | Output JSON | -       |

```bash
maestro-cli lite profile read <profile-id> --json
```

## `maestro-cli lite profile save`

Save a complete profile JSON using native URL, SSH, and identity validation; returns the saved profile

| Option          | Description                                                                                | Default |
| --------------- | ------------------------------------------------------------------------------------------ | ------- |
| `--file <path>` | Profile JSON file (same fields as profile read; id, name, transport, url, and ssh for SSH) | -       |
| `--json`        | Output JSON                                                                                | -       |

```bash
maestro-cli lite profile save --file profile.json
```

## `maestro-cli lite profile remove <id>`

Remove local connection preferences only; never stops host work

| Option   | Description                                                 | Default |
| -------- | ----------------------------------------------------------- | ------- |
| `--yes`  | Explicitly confirm profile deletion without a native dialog | -       |
| `--json` | Output JSON                                                 | -       |

```bash
maestro-cli lite profile remove <profile-id> --yes
```

## `maestro-cli lite profile reset-identity <id>`

Disconnect and forget the validated host identity; verify the host out of band before connecting again

| Option   | Description                                               | Default |
| -------- | --------------------------------------------------------- | ------- |
| `--yes`  | Explicitly confirm identity reset without a native dialog | -       |
| `--json` | Output JSON                                               | -       |

```bash
maestro-cli lite profile reset-identity <profile-id> --yes
```

## `maestro-cli lite connect <id>`

Connect to a saved profile using the native TLS, SSH, authentication, and identity checks

| Option   | Description | Default |
| -------- | ----------- | ------- |
| `--json` | Output JSON | -       |

```bash
maestro-cli lite connect <profile-id>
```

## `maestro-cli lite discovery`

Local-network and consented Tailscale peer or advertised Service discovery

## `maestro-cli lite discovery show`

Show the native discovery view in the Lite client

```bash
maestro-cli lite discovery show
```

## `maestro-cli lite discovery status`

Read the discovered hosts, each with its key and generation, and any pairing state

```bash
maestro-cli lite discovery status
```

## `maestro-cli lite discovery stop`

Stop browsing for hosts; saved profiles and connections are not changed

```bash
maestro-cli lite discovery stop
```

## `maestro-cli lite discovery start`

Start browsing for hosts on the local network and through Tailscale

| Option               | Description                                                                                                        | Default |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ | ------- |
| `--interface <ipv4>` | Advanced override: use one approved LAN interface instead of automatic selection                                   | -       |
| `--no-lan`           | Do not browse local-network advertisements                                                                         | -       |
| `--no-tailscale`     | Do not read existing Tailscale client service metadata                                                             | -       |
| `--tailscale-peers`  | Allow direct HTTP Maestro checks on Tailscale TCP 56036 for up to 32 existing peers per refresh; no login or trust | -       |

```bash
maestro-cli lite discovery start
maestro-cli lite discovery start --no-tailscale
```

## `maestro-cli lite discovery import`

Read an expiring host invitation from stdin; never connect or save trust

```bash
maestro-cli lite discovery import < invitation.txt
```

## `maestro-cli lite pair`

Attended metadata-only PIN proof; never creates a full Maestro login

## `maestro-cli lite pair request <key>`

Ask a discovered host to pair with this client; the host shows a six-digit PIN to the person there

| Option             | Description                      | Default |
| ------------------ | -------------------------------- | ------- |
| `--generation <n>` | Generation from discovery status | -       |
| `--name <label>`   | Self-asserted client label       | -       |

```bash
maestro-cli lite pair request <host-key> --generation 3 --name "Work laptop"
```

## `maestro-cli lite pair submit`

Answer the active pairing request with the PIN the host showed

| Option        | Description                                          | Default |
| ------------- | ---------------------------------------------------- | ------- |
| `--pin-stdin` | Read six-digit PIN from stdin, not process arguments | -       |

```bash
maestro-cli lite pair submit --pin-stdin < pin.txt
```

## `maestro-cli lite pair read`

Read the connection details the host released to the completed pairing

```bash
maestro-cli lite pair read
```

## `maestro-cli lite pair cancel`

Cancel the active pairing request; nothing is saved

```bash
maestro-cli lite pair cancel
```

## `maestro-cli lite status`

Read connection status, errors, selected profile, and local presentation state

| Option   | Description | Default |
| -------- | ----------- | ------- |
| `--json` | Output JSON | -       |

```bash
maestro-cli lite status --json
```

## `maestro-cli lite reconnect`

Reconnect the selected profile without replaying host commands

| Option   | Description | Default |
| -------- | ----------- | ------- |
| `--json` | Output JSON | -       |

```bash
maestro-cli lite reconnect
```

## `maestro-cli lite disconnect`

Disconnect this client and stop only its owned SSH tunnel; host work continues

| Option   | Description | Default |
| -------- | ----------- | ------- |
| `--json` | Output JSON | -       |

```bash
maestro-cli lite disconnect
```

## `maestro-cli lite connections`

Show the native connection picker

| Option   | Description | Default |
| -------- | ----------- | ------- |
| `--json` | Output JSON | -       |

```bash
maestro-cli lite connections
```

## `maestro-cli lite commands`

Show the native connection command palette

| Option   | Description | Default |
| -------- | ----------- | ------- |
| `--json` | Output JSON | -       |

```bash
maestro-cli lite commands
```

## `maestro-cli lite dismiss`

Return to the remote view or stay on setup; never close Lite

| Option   | Description                                           | Default |
| -------- | ----------------------------------------------------- | ------- |
| `--json` | Output JSON                                           | -       |
| `--yes`  | Accepted for compatibility; dismiss never closes Lite | -       |

```bash
maestro-cli lite dismiss
```

## `maestro-cli lite close`

Close Maestro Lite only; host work continues

| Option   | Description                                                    | Default |
| -------- | -------------------------------------------------------------- | ------- |
| `--json` | Output JSON                                                    | -       |
| `--yes`  | Explicitly confirm closing this client without a native dialog | -       |

```bash
maestro-cli lite close --yes
```

## `maestro-cli git`

Review and change an agent repository (local or SSH)

## `maestro-cli git stage <agent> <paths...>`

Stage repository-relative paths

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli git stage <agent> src/index.ts docs/readme.md
```

## `maestro-cli git unstage <agent> <paths...>`

Unstage repository-relative paths

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli git unstage <agent> src/index.ts
```

## `maestro-cli git revert <agent> <paths...>`

Discard selected changes and delete selected new files (requires --yes)

| Option   | Description                                       | Default |
| -------- | ------------------------------------------------- | ------- |
| `--json` | Output as JSON (for scripting)                    | -       |
| `--yes`  | Confirm discarding changes and deleting new files | -       |

```bash
maestro-cli git revert <agent> src/scratch.ts --yes
```

## `maestro-cli git commit <agent>`

Stage and commit all pending changes, including new files

| Option                    | Description                    | Default |
| ------------------------- | ------------------------------ | ------- |
| `-m, --message <message>` | Commit message                 | -       |
| `--json`                  | Output as JSON (for scripting) | -       |

```bash
maestro-cli git commit <agent> -m "Fix the login test"
```

## `maestro-cli git status <agent>`

Read staged, working-tree, and untracked file status

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli git status <agent> --json
```

## `maestro-cli agent-run`

Record and inspect agent runs

## `maestro-cli agent-run record`

Record or update an agent run from a JSON file

| Option          | Description                    | Default |
| --------------- | ------------------------------ | ------- |
| `--file <json>` | Agent run JSON file            | -       |
| `--json`        | Output as JSON (for scripting) | -       |

```bash
maestro-cli agent-run record --file run.json
```

## `maestro-cli agent-run append-event <run-id>`

Append an event to an agent run

| Option              | Description                           | Default |
| ------------------- | ------------------------------------- | ------- |
| `--type <type>`     | Event type                            | -       |
| `--status <status>` | Update the run status with this event | -       |
| `--message <text>`  | Human-readable event message          | -       |
| `--json`            | Output as JSON (for scripting)        | -       |

```bash
maestro-cli agent-run append-event <run-id> --type progress --message "Tests passed"
```

## `maestro-cli agent-run list`

List recent agent runs

| Option              | Description                    | Default |
| ------------------- | ------------------------------ | ------- |
| `--status <status>` | Filter by run status           | -       |
| `--campaign <id>`   | Filter by campaign id          | -       |
| `--limit <n>`       | Maximum number of runs to show | -       |
| `--json`            | Output as JSON (for scripting) | -       |

```bash
maestro-cli agent-run list --status running --limit 10 --json
```

## `maestro-cli agent-run show <run-id>`

Show an agent run and its events

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli agent-run show <run-id> --json
```

## `maestro-cli campaign`

Record and inspect agent campaigns

## `maestro-cli campaign record`

Record or update a campaign from a JSON file

| Option          | Description                    | Default |
| --------------- | ------------------------------ | ------- |
| `--file <json>` | Campaign JSON file             | -       |
| `--json`        | Output as JSON (for scripting) | -       |

```bash
maestro-cli campaign record --file campaign.json
```

## `maestro-cli campaign list`

List campaigns

| Option              | Description                         | Default |
| ------------------- | ----------------------------------- | ------- |
| `--status <status>` | Filter by campaign status           | -       |
| `--limit <n>`       | Maximum number of campaigns to show | -       |
| `--json`            | Output as JSON (for scripting)      | -       |

```bash
maestro-cli campaign list --limit 10 --json
```

## `maestro-cli campaign show <id>`

Show a campaign

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli campaign show <campaign-id> --json
```

## `maestro-cli list`

List resources

## `maestro-cli list groups`

List all session groups

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli list groups --json
```

## `maestro-cli list agents`

List all agents, with each one's group and what it is for

| Option               | Description                                                                          | Default |
| -------------------- | ------------------------------------------------------------------------------------ | ------- |
| `-g, --group <id>`   | Filter by group ID                                                                   | -       |
| `-d, --descriptions` | Print each agent's peer description under it (JSON always has it)                    | -       |
| `--visible-only`     | Leave out agents in hidden groups                                                    | -       |
| `--hidden-only`      | Only agents in a hidden group                                                        | -       |
| `--reachable`        | Only the agents the caller may reach right now, with the access (Consult / Delegate) | -       |
| `--from <agent>`     | The caller for --reachable (default: this shell's agent, MAESTRO_CALLER_AGENT_ID)    | -       |
| `--peer <name>`      | List the agents on one Federation peer (an SSH remote's name)                        | -       |
| `--all-peers`        | List local agents, then the agents on every SSH remote that runs a Federation host   | -       |
| `--json`             | Output as JSON (for scripting)                                                       | -       |

```bash
maestro-cli list agents --group <group-id> --json
maestro-cli list agents --visible-only -d
maestro-cli list agents --reachable -d
```

## `maestro-cli list playbooks`

List playbooks (optionally filter by agent)

| Option             | Description                           | Default |
| ------------------ | ------------------------------------- | ------- |
| `-a, --agent <id>` | Agent ID (shows all if not specified) | -       |
| `--json`           | Output as JSON (for scripting)        | -       |

```bash
maestro-cli list playbooks --agent <agent-id>
```

## `maestro-cli list sessions <agent-id>`

List agent sessions (most recent first)

| Option                   | Description                                            | Default |
| ------------------------ | ------------------------------------------------------ | ------- |
| `-l, --limit <count>`    | Maximum number of sessions to show (default: 25)       | -       |
| `-k, --skip <count>`     | Number of sessions to skip for pagination (default: 0) | -       |
| `-s, --search <keyword>` | Filter sessions by keyword in name or first message    | -       |
| `--json`                 | Output as JSON (for scripting)                         | -       |

```bash
maestro-cli list sessions <agent-id> --limit 10 --search "auth"
```

## `maestro-cli list ssh-remotes`

List all configured SSH remotes

| Option   | Description                          | Default |
| -------- | ------------------------------------ | ------- |
| `--json` | Output as JSON lines (for scripting) | -       |

```bash
maestro-cli list ssh-remotes --json
```

## `maestro-cli list models <provider>`

List the models a provider offers (e.g. opencode, claude-code), as the model pickers see them

| Option              | Description                                                        | Default |
| ------------------- | ------------------------------------------------------------------ | ------- |
| `--refresh`         | Re-run discovery past the cache and update every open model picker | -       |
| `--ssh-remote <id>` | Discover on this SSH remote instead of this machine                | -       |
| `--json`            | Output as JSON (for scripting)                                     | -       |

```bash
maestro-cli list models
```

## `maestro-cli list providers [provider]`

List the provider CLIs Maestro detects (e.g. claude-code, codex), as New Agent lists them

| Option                      | Description                                                                                                                                                           | Default |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--recheck`                 | Detect again past the cache, like the refresh beside a provider in New Agent (finds a CLI installed after Maestro started, and says why a named one is still missing) | -       |
| `--ssh-remote <id-or-name>` | Detect on this SSH remote (ID or name) instead of this machine                                                                                                        | -       |
| `--json`                    | Output as JSON (for scripting)                                                                                                                                        | -       |

```bash
maestro-cli list providers --json
maestro-cli list providers codex --recheck
```

## `maestro-cli list terminals`

List open terminal tabs in the desktop app (all agents unless --agent is given)

| Option             | Description                                 | Default |
| ------------------ | ------------------------------------------- | ------- |
| `-a, --agent <id>` | Only list terminals belonging to this agent | -       |
| `--json`           | Output as JSON (for scripting)              | -       |

```bash
maestro-cli list terminals --agent <agent-id>
```

## `maestro-cli show`

Show details of a resource

## `maestro-cli show agent <id>`

Show agent details: settings, the environment it is spawned with, peers, history and usage stats

| Option           | Description                                               | Default |
| ---------------- | --------------------------------------------------------- | ------- |
| `--show-secrets` | Print secret environment values in full instead of masked | -       |
| `--json`         | Output as JSON (for scripting)                            | -       |

```bash
maestro-cli show agent <agent-id> --json
maestro-cli show agent <agent-id> --show-secrets
```

## `maestro-cli show playbook <id>`

Show detailed information about a playbook

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli show playbook <playbook-id>
```

## `maestro-cli playbook <playbook-id>`

Run a playbook

| Option                 | Description                                                                                                 | Default |
| ---------------------- | ----------------------------------------------------------------------------------------------------------- | ------- |
| `--dry-run`            | Show what would be executed without running                                                                 | -       |
| `--no-history`         | Do not write history entries                                                                                | -       |
| `--json`               | Output as JSON lines (for scripting)                                                                        | -       |
| `--debug`              | Show detailed debug output for troubleshooting                                                              | -       |
| `--verbose`            | Show full prompt sent to agent on each iteration                                                            | -       |
| `--no-synopsis`        | Skip synopsis generation after each task (reduces overhead)                                                 | -       |
| `--wait`               | Wait for agent to become available if busy                                                                  | -       |
| `--model <model>`      | Model to use for this run only, overriding the agent's configured default                                   | -       |
| `--effort <effort>`    | Reasoning effort for this run only, overriding the agent's configured default                               | -       |
| `--ignore-model-hints` | Ignore MAESTRO:MODEL markers in the documents and run every task at --model/--effort (or the agent default) | -       |

```bash
maestro-cli playbook <playbook-id> --dry-run
maestro-cli playbook <playbook-id> --wait --json
```

## `maestro-cli goal-run <agent-id> <goal>`

Launch a Goal-Driven Auto Run: pursue a free-text goal until done

| Option                            | Description                                                                                                                                                                    | Default |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| `--exit-criteria <text>`          | What "done" looks like and when to declare a deadlock (guides the agent; not enforced)                                                                                         | -       |
| `--verify <command>`              | Command Maestro runs when the agent says it is done; only exit code 0 completes the run                                                                                        | -       |
| `--max-iterations <n>`            | Cap iterations (default: infinite)                                                                                                                                             | -       |
| `--persist <window>`              | Keep the run going whatever the agent reports: 6h, 12h, 18h, or 1d-7d (no iteration cap). With --verify, each claim is still checked and the last one decides how the run ends | -       |
| `--no-history`                    | Do not write history entries                                                                                                                                                   | -       |
| `--json`                          | Output as JSON lines (for scripting)                                                                                                                                           | -       |
| `--verbose`                       | Show full prompt sent to agent on each iteration                                                                                                                               | -       |
| `--visible`                       | Run inside the Maestro desktop app (visible Auto Run) instead of headlessly                                                                                                    | -       |
| `--wait`                          | With --visible, wait for the agent to become available if busy                                                                                                                 | -       |
| `--model <model>`                 | Model to use for this run only, overriding the agent's configured default                                                                                                      | -       |
| `--effort <effort>`               | Reasoning effort for this run only, overriding the agent's configured default                                                                                                  | -       |
| `--model-source <target>`         | Where this run's model runs, overriding the agent's model source: &lt;source id>:&lt;model>, or "provider"                                                                     | -       |
| `--model-source-context <tokens>` | Context size for the model named by --model-source                                                                                                                             | -       |

```bash
maestro-cli goal-run <agent-id> "Make the build pass" --exit-criteria "npm test exits 0" --max-iterations 5
```

## `maestro-cli goal-verify <agent-id> <command>`

Test a goal run's --verify command in the agent's directory, on its own host

| Option   | Description                           | Default |
| -------- | ------------------------------------- | ------- |
| `--json` | Output as a JSON line (for scripting) | -       |

```bash
maestro-cli goal-verify <agent-id> "npm test"
```

## `maestro-cli run-doc <docs...>`

Run one or more Auto Run documents headlessly (no saved playbook required)

| Option                  | Description                                                                                                 | Default |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`      | Target agent by ID or name (use "maestro-cli list agents" to find agents)                                   | -       |
| `-p, --prompt <text>`   | Custom prompt for the run (defaults to the Auto Run prompt)                                                 | -       |
| `--loop`                | Enable looping                                                                                              | -       |
| `--max-loops <n>`       | Maximum loop count (implies --loop)                                                                         | -       |
| `--reset-on-completion` | Enable reset-on-completion for all documents                                                                | -       |
| `--dry-run`             | Show what would be executed without running                                                                 | -       |
| `--no-history`          | Do not write history entries                                                                                | -       |
| `--json`                | Output as JSON lines (for scripting)                                                                        | -       |
| `--debug`               | Show detailed debug output for troubleshooting                                                              | -       |
| `--verbose`             | Show full prompt sent to agent on each iteration                                                            | -       |
| `--no-synopsis`         | Skip synopsis generation after each task (reduces overhead)                                                 | -       |
| `--wait`                | Wait for agent to become available if busy                                                                  | -       |
| `--model <model>`       | Model to use for this run only, overriding the agent's configured default                                   | -       |
| `--effort <effort>`     | Reasoning effort for this run only, overriding the agent's configured default                               | -       |
| `--ignore-model-hints`  | Ignore MAESTRO:MODEL markers in the documents and run every task at --model/--effort (or the agent default) | -       |

```bash
maestro-cli run-doc ./tasks.md --agent <agent-id> --wait
```

## `maestro-cli clean`

Clean up orphaned resources

## `maestro-cli clean playbooks`

Remove playbooks for deleted sessions

| Option      | Description                                          | Default |
| ----------- | ---------------------------------------------------- | ------- |
| `--dry-run` | Show what would be removed without actually removing | -       |
| `--force`   | Remove even when the agent list is empty             | -       |
| `--json`    | Output as JSON (for scripting)                       | -       |

```bash
maestro-cli clean playbooks --dry-run
```

## `maestro-cli send <agent-id> <message>`

Send a message to an agent and get a JSON response

| Option                             | Description                                                                                                                                                                                                                     | Default |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `-s, --session <id>`               | Resume a PROVIDER session id (the sessionId a previous send returned, or one from `list sessions`), not a Maestro tab id. Runs headless beside the desktop; to deliver into a live tab use `dispatch --tab <tab-id> --queue`    | -       |
| `-r, --read-only`                  | Run in read-only/plan mode (agent cannot modify files)                                                                                                                                                                          | -       |
| `-t, --tab`                        | Open/focus the session tab in Maestro desktop                                                                                                                                                                                   | -       |
| `--model <model>`                  | Run this one turn on a model other than the agent's own. "auto" asks the model router for the tier and effort this message needs (see: s1 route). On a peer:agent it is your own choice for this turn ("auto" is refused there) | -       |
| `--require-plugin-tools`           | Fail if a desktop-backed run with plugin tools is unavailable                                                                                                                                                                   | -       |
| `--require-tool-receipt <tool-id>` | Require a host-observed delivery receipt from this plugin tool ID                                                                                                                                                               | -       |
| `--no-system-prompt`               | Skip the Maestro system prompt (agent identity, git branch, history path, conductor profile). Default is to include it for parity with the desktop app.                                                                         | -       |
| `--no-history`                     | Do not write a History entry for this turn (written by default, desktop app running or not)                                                                                                                                     | -       |
| `--no-synopsis`                    | Skip the synopsis turn; the History entry carries the response instead                                                                                                                                                          | -       |
| `--json`                           | Output as JSON (this verb always does; accepted so every verb takes --json)                                                                                                                                                     | -       |
| `--effort <level>`                 | peer:agent only: the effort for this one turn, your own choice                                                                                                                                                                  | -       |
| `--cyber-access-program <program>` | peer:agent only, Codex: the Cyber Access Program for this one turn: standard (Daybreak off) \| daybreak_blue \| daybreak_red                                                                                                    | -       |

```bash
maestro-cli send <agent-id> "Summarize the open TODOs" --json
maestro-cli send <agent-id> "Now fix the first one" --session <session-id>
maestro-cli send <agent-id> "Review the diff" --read-only
```

## `maestro-cli dispatch <agent-id> <message>`

Dispatch a prompt to an agent in the Maestro desktop app and return its tab/session ID. Inside an Auto Run task, a dispatch that names no tab goes to a new hidden tab, and the run waits for it and hands its result to the next turn (autoRunTracked in the reply).

| Option                            | Description                                                                                                                                                                                                                                                                                                                                                                                    | Default |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--dispatch-id <uuid>`            | For dispatch and --queue: reconcile the same dispatch after an unknown acknowledgment; never generate another send for it                                                                                                                                                                                                                                                                      | -       |
| `--new-tab`                       | Create a fresh AI tab and deliver the prompt into it. The tab is hidden by default: it is named from the prompt but draws no chip until the user opens it from the completion toast or the delegation pill. It runs now, even while another tab of the agent is working.                                                                                                                       | -       |
| `--visible`                       | With --new-tab: give the new tab a chip in the tab strip instead of creating it hidden (it still opens in the background unless --focus)                                                                                                                                                                                                                                                       | -       |
| `--background`                    | Leave the view where it is (default with --new-tab; suppresses the agent switch otherwise)                                                                                                                                                                                                                                                                                                     | -       |
| `-t, --tab <id>`                  | Target an existing tab by its tab id (mutually exclusive with --new-tab)                                                                                                                                                                                                                                                                                                                       | -       |
| `-f, --force`                     | Write into a tab that is itself mid-turn (interleaves two answers); requires allowConcurrentSend. An idle tab of a busy agent needs no --force. Cannot be combined with --new-tab.                                                                                                                                                                                                             | -       |
| `--focus`                         | Switch to and focus the target agent/tab when dispatching (by default dispatch runs in the background without stealing focus)                                                                                                                                                                                                                                                                  | -       |
| `--queue`                         | If the target tab is busy, queue the prompt into the execution queue (FIFO) instead of rejecting it; an idle target tab dispatches immediately, even while another tab of the agent is working. Cannot be combined with --new-tab or --force. Returns the queue position.                                                                                                                      | -       |
| `--wait`                          | Alias for --queue                                                                                                                                                                                                                                                                                                                                                                              | -       |
| `--if-last-message <message-id>`  | Deliver only if this is still the tab's last message (the last `id` from `session show <tab-id> --json`) and no turn is running. Otherwise nothing is sent and the code is LAST_MESSAGE_CHANGED. Requires --tab; cannot be combined with --new-tab, --queue, --held, --force or --shell. Not available for a hosted agent (UNSUPPORTED).                                                       | -       |
| `--unless-auto-drive`             | Send only if Auto Drive is off for the agent. Otherwise nothing is sent and the code is AUTO_DRIVE_ON. For an answer to a finished turn, which Auto Drive would answer too. Cannot be combined with --queue, --held or --shell.                                                                                                                                                                | -       |
| `--routing <mode>`                | How the message's @mentions run, like the composer's routing strip: parallel (both answer, this agent waits for the reply), consult-first (the mentioned agent answers first), handoff (this agent's answer is sent on), or only (just the mentioned agents answer). Overrides what the wording implies. Requires an @mention of another agent in the message; read it back with `queue list`. | -       |
| `--held`                          | Queue the prompt PAUSED, even when the agent is idle, like the Send menu's Queue Held. It keeps its place until `queue resume <item-id>`. Implies --queue; returns the item id.                                                                                                                                                                                                                | -       |
| `--notify-on-complete <agent-id>` | Wake this agent with a real turn in its live tab when THIS dispatch finishes. Correlated to the dispatched tab, fires exactly once, and waits for a multi-task Auto Run to finish rather than firing per task. Requires --new-tab or --tab.                                                                                                                                                    | -       |
| `--callback-tab <id>`             | Specific tab of the --notify-on-complete agent to wake (default: the calling tab when an agent notifies itself, else a new tab)                                                                                                                                                                                                                                                                | -       |
| `--callback-prompt <text>`        | Override the callback prompt body. \{\{DISPATCH_STATUS\}\}, \{\{DISPATCH_TAB_ID\}\}, \{\{DISPATCH_TARGET_ID\}\}, \{\{DISPATCH_OUTPUT\}\}, \{\{DISPATCH_DURATION\}\}, \{\{DISPATCH_TASKS_COMPLETED\}\}, \{\{DISPATCH_TASKS_TOTAL\}\}, \{\{DISPATCH_PROMPT\}\}, \{\{DISPATCH_STATUS_NOTE\}\} and \{\{DISPATCH_CALLBACK_ID\}\} are substituted.                                                   | -       |
| `--callback-timeout <seconds>`    | Give up and fire a timeout callback after this long (default 3600, max 86400). Inside an Auto Run task it also bounds how long the run waits for this dispatch                                                                                                                                                                                                                                 | -       |
| `--json`                          | Output as JSON (this verb always does; accepted so every verb takes --json)                                                                                                                                                                                                                                                                                                                    | -       |
| `--shell`                         | Run &lt;message> as a shell command in the chat (command mode, the composer's `!`) instead of sending it to the agent. It runs now in the agent's working directory, even mid-turn; the agent never sees it. Returns a runId for `shell read`. Takes --tab, --background and --focus only.                                                                                                     | -       |
| `--shell`                         | Run &lt;message> as a shell command in the chat (command mode, the composer's `!`) instead of sending it to the agent. It runs now in the agent's working directory, even mid-turn; the agent never sees it. Returns a runId for `shell read`. Takes --tab, --run-id, --background and --focus only.                                                                                           | -       |
| `--run-id <id>`                   | With --shell: the id the run takes (default: a new one). A failure prints it too: retry with it, and a command that did start is answered, never run a second time.                                                                                                                                                                                                                            | -       |

```bash
maestro-cli dispatch <agent-id> "Run the tests"
maestro-cli dispatch <agent-id> "Start a review pass" --new-tab
```

## `maestro-cli ask <agent-id> <question>`

Ask another agent a question and print its answer (background consult - never touches the target's open conversation)

| Option                | Description                                                                                                                                                                                                                                  | Default |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--from <agent-id>`   | Your own agent id. Names the consult on the target, keeps continuity across repeat asks, forwards your working directory so it can read your project, and lets Stop cancel the consult. Defaults to the agent this runs under inside Maestro | -       |
| `--with-context`      | Forward your current transcript as context. Off by default: ask sends a self-contained question in a fresh context                                                                                                                           | -       |
| `--btw`               | Ask a side question (`/btw`) instead: answered from a throwaway fork of the agent's tab conversation, runs even while that tab is busy, and is never written to it. Claude Code agents only; the answer also shows on that tab's /btw card   | -       |
| `--tab <tab-id>`      | With --btw: the AI tab whose conversation to fork (default: its active tab)                                                                                                                                                                  | -       |
| `--timeout <seconds>` | How long to wait for the answer (default 600, min 10, max 3600)                                                                                                                                                                              | -       |
| `--json`              | Output the answer as JSON                                                                                                                                                                                                                    | -       |

```bash
maestro-cli ask <agent-id> "Which module owns retries?" --from <your-agent-id>
```

`ask` is a background consult: it prints an answer without touching the target agent's open conversation. `dispatch` hands over work and returns a tab ID; with `--new-tab`, background tabs are hidden unless `--visible` is passed. Ask a self-contained question, or pass `--with-context` to include your transcript. The consult is recorded in the target's history.

```bash
maestro-cli ask "Substrate PedTome" "How does your authentication gate work?" --from "$MY_AGENT_ID"
```

## `maestro-cli queue`

Inspect and manage the desktop execution queue (from dispatch --queue)

## `maestro-cli queue list`

List queued execution items as JSON (all agents, or one with --agent)

| Option             | Description                                                                                                                      | Default |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Only list items for this agent (default: every agent with queued items)                                                          | -       |
| `--filter <text>`  | Only items that match every word, like the Execution Queue's filter box: fuzzy on agent and tab names, plain text on the message | -       |
| `--json`           | Output as JSON (this verb always does; accepted so every verb takes --json)                                                      | -       |

```bash
maestro-cli queue list --agent <agent-id>
maestro-cli queue list --filter "release notes"
```

## `maestro-cli queue remove <item-id>`

Remove a queued item by its id (from dispatch --queue output or queue list)

| Option             | Description                                                                 | Default |
| ------------------ | --------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent whose queue the item belongs to (required)                            | -       |
| `--json`           | Output as JSON (this verb always does; accepted so every verb takes --json) | -       |

```bash
maestro-cli queue remove <item-id> --agent <agent-id>
```

## `maestro-cli queue hold <item-id>`

Hold a queued item, like the Hold button on its queued card: it keeps its place but does not run until resumed

| Option             | Description                                      | Default |
| ------------------ | ------------------------------------------------ | ------- |
| `-a, --agent <id>` | Agent whose queue the item belongs to (required) | -       |

```bash
maestro-cli queue hold <item-id> --agent <agent-id>
```

## `maestro-cli queue resume <item-id>`

Resume a held queued item, like the Resume button on its queued card: it runs when its turn comes

| Option             | Description                                      | Default |
| ------------------ | ------------------------------------------------ | ------- |
| `-a, --agent <id>` | Agent whose queue the item belongs to (required) | -       |

```bash
maestro-cli queue resume <item-id> --agent <agent-id>
```

## `maestro-cli queue merge <item-id>`

Merge a queued message into the message above it on the same tab, like the Merge button on its queued card: the two are sent as one message, in the upper one's place

| Option             | Description                                      | Default |
| ------------------ | ------------------------------------------------ | ------- |
| `-a, --agent <id>` | Agent whose queue the item belongs to (required) | -       |

```bash
maestro-cli queue merge <item-id> --agent <agent-id>
```

## `maestro-cli queue edit <item-id>`

Rewrite a queued message in place, like the Edit button on its queued card. It keeps its place, hold, and images. --model / --effort replace its own pair (one left out means the default); with neither it keeps them.

| Option              | Description                                      | Default |
| ------------------- | ------------------------------------------------ | ------- |
| `-a, --agent <id>`  | Agent whose queue the item belongs to (required) | -       |
| `-t, --text <text>` | The new message text (required)                  | -       |
| `--model <model>`   | Model the message runs with                      | -       |
| `--effort <effort>` | Effort the message runs with                     | -       |

```bash
maestro-cli queue edit <item-id> --agent <agent-id> --text "Run the tests too"
```

## `maestro-cli queue move <item-id>`

Move a queued item to another place, like dragging its queued card. --to counts from 0 (the first item that waits); with --tab it counts only that tab's items, as the tab's queue list draws them.

| Option             | Description                                       | Default |
| ------------------ | ------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent whose queue the item belongs to (required)  | -       |
| `--to <position>`  | Where the item goes, 0 being the first (required) | -       |
| `--tab <tab-id>`   | Count positions among this tab's items only       | -       |

```bash
maestro-cli queue move <item-id> --agent <agent-id> --to 0
```

## `maestro-cli queue send-now <item-id>`

Run a queued item now instead of in its turn, like the Force Send button on its queued card. It never runs over a turn on its own tab; beside another tab's turn it runs in parallel only when Forced Parallel Execution is on.

| Option             | Description                                      | Default |
| ------------------ | ------------------------------------------------ | ------- |
| `-a, --agent <id>` | Agent whose queue the item belongs to (required) | -       |

```bash
maestro-cli queue send-now <item-id> --agent <agent-id>
```

## `maestro-cli queue steer <item-id>`

Steer a queued message into the turn already running on its tab, like the Steer button on the queued card (Claude agents on the interactive token source, or Codex agents on the app-server transport). The item leaves the queue once the agent has it and returns if the agent never takes it.

| Option             | Description                                                                 | Default |
| ------------------ | --------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent whose queue the item belongs to (required)                            | -       |
| `--json`           | Output as JSON (this verb always does; accepted so every verb takes --json) | -       |

```bash
maestro-cli queue steer <item-id> --agent <agent-id>
```

## `maestro-cli window`

List Maestro windows, and move agents or whole groups between them

## `maestro-cli window list`

List open windows and the agents each one holds

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli window list
```

## `maestro-cli window move-agent <agent-id>`

Move an agent (with its worktrees) to another window

| Option          | Description                                                   | Default |
| --------------- | ------------------------------------------------------------- | ------- |
| `--to <window>` | "new", "main", a window number, a window id, or a window name | -       |
| `--json`        | Output as JSON                                                | -       |

```bash
maestro-cli window move-agent <agent-id> --to new
```

## `maestro-cli window move-group <group-id>`

Move every agent in a group (with subgroups when nesting is on) to another window

| Option          | Description                                                   | Default |
| --------------- | ------------------------------------------------------------- | ------- |
| `--to <window>` | "new", "main", a window number, a window id, or a window name | -       |
| `--json`        | Output as JSON                                                | -       |

```bash
maestro-cli window move-group <group-id> --to main
```

## `maestro-cli account`

List an agent's provider accounts, or switch the agent to another

## `maestro-cli account list`

List the provider accounts an agent can run as, with who is signed in

| Option             | Description                | Default |
| ------------------ | -------------------------- | ------- |
| `-a, --agent <id>` | Agent to list accounts for | -       |
| `--json`           | Output as JSON             | -       |

```bash
maestro-cli account list --agent <agent-id>
```

## `maestro-cli account switch`

Run an agent as another provider account (no login; open conversations carry over)

| Option              | Description                                         | Default |
| ------------------- | --------------------------------------------------- | ------- |
| `-a, --agent <id>`  | Agent to switch                                     | -       |
| `--to <accountKey>` | Account directory to switch to (see `account list`) | -       |
| `--json`            | Output as JSON                                      | -       |

```bash
maestro-cli account switch --agent <agent-id> --to <account-key>
```

## `maestro-cli account hosts`

List the provider accounts turned on for each SSH host (Sign in Everywhere)

| Option    | Description                                                                                           | Default |
| --------- | ----------------------------------------------------------------------------------------------------- | ------- |
| `--check` | Connect to those hosts and ask whether each account is signed in                                      | -       |
| `--find`  | Connect to every enabled host, and turn on each account that is set up there, except those turned off | -       |
| `--json`  | Output as JSON                                                                                        | -       |

```bash
maestro-cli account hosts --check
maestro-cli account hosts --find
```

## `maestro-cli account host-add`

Turn an account of this computer on for an SSH host, so its login there is checked

| Option            | Description                                                            | Default |
| ----------------- | ---------------------------------------------------------------------- | ------- |
| `--provider <id>` | Provider: claude-code, codex or antigravity                            | -       |
| `--account <dir>` | Account directory name, such as .claude-work (.gemini for antigravity) | -       |
| `--host <remote>` | SSH remote, by name or id (see `list ssh-remotes`)                     | -       |
| `--json`          | Output as JSON                                                         | -       |

```bash
maestro-cli account host-add --provider claude-code --account .claude-work --host devbox
```

## `maestro-cli account host-remove`

Turn an account off for an SSH host (the login on the host stays as it is)

| Option            | Description                                                            | Default |
| ----------------- | ---------------------------------------------------------------------- | ------- |
| `--provider <id>` | Provider: claude-code, codex or antigravity                            | -       |
| `--account <dir>` | Account directory name, such as .claude-work (.gemini for antigravity) | -       |
| `--host <remote>` | SSH remote, by name or id (see `list ssh-remotes`)                     | -       |
| `--json`          | Output as JSON                                                         | -       |

```bash
maestro-cli account host-remove --provider claude-code --account .claude-work --host devbox
```

## `maestro-cli account sign-in`

Open Sign in Everywhere and start every login that is due; approve each in the browser

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli account sign-in
```

## `maestro-cli shell`

Read or stop a shell command run in an AI chat (start one with dispatch --shell)

## `maestro-cli shell read <agent-id> [run-id]`

Print a chat shell command's output (default: the newest in the tab, whoever ran it)

| Option                | Description                                                                              | Default |
| --------------------- | ---------------------------------------------------------------------------------------- | ------- |
| `-t, --tab <id>`      | AI tab to read (default: the agent's active AI tab)                                      | -       |
| `--tail <n>`          | Return only the last N lines (default: 200)                                              | -       |
| `--wait`              | Wait for the command to finish before printing                                           | -       |
| `--timeout <seconds>` | With --wait: give up and exit 1 after this long (default 120); the command keeps running | -       |
| `--json`              | Output as JSON: status, exit code, duration, and output                                  | -       |

```bash
maestro-cli shell read <agent-id> <run-id> --wait --tail 50
```

## `maestro-cli shell stop <agent-id> [run-id]`

Stop a running chat shell command, as the card's Stop button does

| Option           | Description                                           | Default |
| ---------------- | ----------------------------------------------------- | ------- |
| `-t, --tab <id>` | AI tab to act on (default: the agent's active AI tab) | -       |
| `--json`         | Output as JSON                                        | -       |

```bash
maestro-cli shell stop <agent-id> <run-id>
```

## `maestro-cli snooze`

Park a tab until later, and manage what is parked

## `maestro-cli snooze tab <tab-id> <when>`

Snooze a tab or tiled group until &lt;when> (e.g. 2h, tomorrow, "next fri 3pm")

| Option                     | Description                                                                                                     | Default |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`         | Agent that owns the tab. Required for a file, terminal, browser, or group tab, which are not in the AI tab list | -       |
| `-n, --note <text>`        | Note-to-self surfaced in the wake notification                                                                  | -       |
| `-p, --wake-prompt <text>` | Prompt sent to the agent the moment the tab comes back (AI tabs and groups only)                                | -       |
| `--background`             | Park it without flashing the "Snoozed until ..." confirmation                                                   | -       |
| `--focus`                  | Show the confirmation flash (the default)                                                                       | -       |
| `--json`                   | Output the stored snooze as JSON                                                                                | -       |

```bash
maestro-cli snooze tab <tab-id> 2h --note "Check the deploy"
maestro-cli snooze tab <tab-id> "tomorrow 9am" --wake-prompt "Continue where you left off"
```

## `maestro-cli snooze list`

List snoozed tabs across every agent, soonest wake first

| Option             | Description                          | Default |
| ------------------ | ------------------------------------ | ------- |
| `-a, --agent <id>` | Only list snoozes held by this agent | -       |
| `--json`           | Output as JSON                       | -       |

```bash
maestro-cli snooze list --agent <agent-id>
```

## `maestro-cli snooze wake <snooze-id>`

Bring a snoozed tab back right now (accepts a unique id prefix)

| Option         | Description                                                       | Default |
| -------------- | ----------------------------------------------------------------- | ------- |
| `--background` | Accepted and ignored: a wake restores the tab without focusing it | -       |
| `--focus`      | Accepted and ignored: a wake restores the tab without focusing it | -       |
| `--json`       | Output as JSON                                                    | -       |

```bash
maestro-cli snooze wake <snooze-id>
```

## `maestro-cli snooze dismiss <snooze-id>`

Drop a snooze and its tab - it won't come back

| Option         | Description                                             | Default |
| -------------- | ------------------------------------------------------- | ------- |
| `--background` | Dismiss it without raising the "Snooze dismissed" toast | -       |
| `--focus`      | Raise the toast (the default)                           | -       |
| `--json`       | Output as JSON                                          | -       |

```bash
maestro-cli snooze dismiss <snooze-id>
```

## `maestro-cli snooze reschedule <snooze-id> <when>`

Move a snooze to a new time, optionally rewriting its note or wake prompt

| Option                     | Description                                         | Default |
| -------------------------- | --------------------------------------------------- | ------- |
| `-n, --note <text>`        | Replace the note (pass an empty string to clear it) | -       |
| `-p, --wake-prompt <text>` | Replace the wake prompt (empty string clears it)    | -       |
| `--json`                   | Output as JSON                                      | -       |

```bash
maestro-cli snooze reschedule <snooze-id> "next fri 3pm"
```

## `maestro-cli snooze history`

Snoozes that have already resolved - woken, unsnoozed, or dismissed

| Option        | Description                         | Default |
| ------------- | ----------------------------------- | ------- |
| `--limit <n>` | Only show the newest &lt;n> entries | -       |
| `--json`      | Output as JSON                      | -       |

```bash
maestro-cli snooze history --limit 20
```

## `maestro-cli unsnooze <snooze-id>`

Bring a snoozed tab back right now (alias for "snooze wake")

| Option         | Description                                                       | Default |
| -------------- | ----------------------------------------------------------------- | ------- |
| `--background` | Accepted and ignored: a wake restores the tab without focusing it | -       |
| `--focus`      | Accepted and ignored: a wake restores the tab without focusing it | -       |
| `--json`       | Output as JSON                                                    | -       |

```bash
maestro-cli unsnooze <snooze-id>
```

## `maestro-cli throughput-gauge`

Show, hide, configure, or read the Throughput Gauge (tokens per second)

## `maestro-cli throughput-gauge show`

Put the gauge on screen (does not move focus)

| Option   | Description                     | Default |
| -------- | ------------------------------- | ------- |
| `--json` | Output the gauge status as JSON | -       |

```bash
maestro-cli throughput-gauge show
```

## `maestro-cli throughput-gauge hide`

Take the gauge off screen

| Option   | Description                     | Default |
| -------- | ------------------------------- | ------- |
| `--json` | Output the gauge status as JSON | -       |

```bash
maestro-cli throughput-gauge hide
```

## `maestro-cli throughput-gauge dock`

Collapse the gauge to a pill in the Left Bar header (hover it to peek, click to float it)

| Option   | Description                     | Default |
| -------- | ------------------------------- | ------- |
| `--json` | Output the gauge status as JSON | -       |

```bash
maestro-cli throughput-gauge dock
```

## `maestro-cli throughput-gauge toggle`

Flip the gauge on or off screen, like the hotkey (scripts should prefer show / hide)

| Option   | Description                     | Default |
| -------- | ------------------------------- | ------- |
| `--json` | Output the gauge status as JSON | -       |

```bash
maestro-cli throughput-gauge toggle
```

## `maestro-cli throughput-gauge set`

Change one or more gauge settings, like the gear on the gauge

| Option               | Description                                              | Default |
| -------------------- | -------------------------------------------------------- | ------- |
| `--scope <scope>`    | Whose output to count: all \| active                     | -       |
| `--metric <metric>`  | Which reading to show: combined \| in \| out             | -       |
| `--layout <layout>`  | One gauge or all three: single \| all                    | -       |
| `--style <style>`    | How the reading is drawn: dial \| vu \| lcd \| sparkline | -       |
| `--window <seconds>` | Rolling-average window in seconds: 5 \| 10 \| 30 \| 60   | -       |
| `--json`             | Output the gauge status as JSON                          | -       |

```bash
maestro-cli throughput-gauge set --metric out --style vu --window 10
```

## `maestro-cli throughput-gauge reset-peak`

Start the peak mark again from the current reading

| Option   | Description                     | Default |
| -------- | ------------------------------- | ------- |
| `--json` | Output the gauge status as JSON | -       |

```bash
maestro-cli throughput-gauge reset-peak
```

## `maestro-cli throughput-gauge status`

Read placement, settings, live rates, and peaks

| Option   | Description                                                                   | Default |
| -------- | ----------------------------------------------------------------------------- | ------- |
| `--json` | Output as JSON (enabled, visible, placement, settings, rates, peak, windowMs) | -       |

```bash
maestro-cli throughput-gauge status --json
```

## `maestro-cli curtains`

Close, raise, or read the theatre curtain over every Maestro window (a visual screen, not a lock)

## `maestro-cli curtains close`

Bring the curtains across every window

| Option   | Description                      | Default |
| -------- | -------------------------------- | ------- |
| `--json` | Output the curtain state as JSON | -       |

```bash
maestro-cli curtains close
```

## `maestro-cli curtains open`

Raise the curtains in every window

| Option   | Description                      | Default |
| -------- | -------------------------------- | ------- |
| `--json` | Output the curtain state as JSON | -       |

```bash
maestro-cli curtains open
```

## `maestro-cli curtains status`

Read whether the curtains are closed

| Option   | Description                        | Default |
| -------- | ---------------------------------- | ------- |
| `--json` | Output as JSON (closed, changedAt) | -       |

```bash
maestro-cli curtains status --json
```

## `maestro-cli nav`

Drive the interface like the keyboard: unread, agents, tabs, panels, files, and every command palette command

## `maestro-cli nav where`

Read the agent and tab in front, the unread filters, which side panels are open, and the modal on top with its tabs

| Option   | Description                                                                                                        | Default |
| -------- | ------------------------------------------------------------------------------------------------------------------ | ------- |
| `--json` | Output as JSON (moved, location, filters, panels, modal: surface, label, tab, tabs, under; null when none is open) | -       |

```bash
maestro-cli nav where --json
```

## `maestro-cli nav overview`

Read every agent and tab with its state: working, errors, unread, starred, snoozed, drafts, queued messages

| Option   | Description                                                                                        | Default |
| -------- | -------------------------------------------------------------------------------------------------- | ------- |
| `--json` | Output as JSON (activeAgentId, agents: id, name, state, queued, tabs, snoozed; groups; groupChats) | -       |

```bash
maestro-cli nav overview
maestro-cli nav overview --json
```

## `maestro-cli nav unread [direction]`

Go to the next (or previous) unread tab, like Next Unread Tab

| Option   | Description                            | Default |
| -------- | -------------------------------------- | ------- |
| `--json` | Output where the window landed as JSON | -       |

```bash
maestro-cli nav unread
maestro-cli nav unread previous
```

## `maestro-cli nav agent [target]`

Go to the next (or previous) agent, like Cmd+], one by place (first | last | a number), or one by name

The target is `next` (the default), `previous`, `first`, `last`, a number from 1 to 99, or an agent name. A place counts the same rows Cmd+] walks, so the Left Bar's filters apply to both. A place past the end fails with the count ("There are only 4 agents.").
Any other word is a name: an exact ID, then a name in any case, then a unique ID prefix. Quote a name with spaces. A name that fits two is refused with their IDs. A name means an agent only. The walk and a place also land on group chats, and the answer then reads `<name>, group chat` (`location.groupChat` in JSON, with the agent and tab fields null).

| Option   | Description                            | Default |
| -------- | -------------------------------------- | ------- |
| `--json` | Output where the window landed as JSON | -       |

```bash
maestro-cli nav agent next
maestro-cli nav agent 3
maestro-cli nav agent last
maestro-cli nav agent "Backend"
```

## `maestro-cli nav tab [target]`

Go to the next (or previous) tab, like Cmd+Shift+], one by place (first | last | a number, like Cmd+1), or one by name

The target is `next` (the default), `previous`, `first`, `last`, a number from 1 to 99, or a tab name. A place counts the tab strip as drawn, the way Cmd+1 to Cmd+9 and Cmd+0 do, so with the unread filter on it counts only the tabs shown. A place past the end fails with the count ("There are only 2 tabs.").
Any other word is a name: an exact ID, then a name in any case, then a unique ID prefix. Quote a name with spaces. A name that fits two is refused with their IDs. The unread filter does not narrow a name. With a group chat in front the verb is refused, since a room has no tabs. An open modal stays open, and the answer names it.

| Option   | Description                            | Default |
| -------- | -------------------------------------- | ------- |
| `--json` | Output where the window landed as JSON | -       |

```bash
maestro-cli nav tab previous
maestro-cli nav tab 2
maestro-cli nav tab first
maestro-cli nav tab "Release Notes"
```

## `maestro-cli nav unread-filter <scope> <mode>`

Show only unread agents, tabs, or both: scope agents | tabs | both, mode on | off | toggle

| Option   | Description                            | Default |
| -------- | -------------------------------------- | ------- |
| `--json` | Output where the window landed as JSON | -       |

```bash
maestro-cli nav unread-filter both on
```

## `maestro-cli nav panel <side> [mode]`

Open, close or toggle a side panel: side left | right, mode open | close | toggle (default toggle)

| Option            | Description                                                            | Default |
| ----------------- | ---------------------------------------------------------------------- | ------- |
| `-t, --tab <tab>` | Turn the right panel to a tab and open it: files \| history \| autorun | -       |
| `--json`          | Output where the window landed as JSON                                 | -       |

```bash
maestro-cli nav panel left close
maestro-cli nav panel right open --tab history
```

## `maestro-cli nav commands`

List every command the command palette (Cmd+K) offers right now, by id and label

| Option                | Description                                                 | Default |
| --------------------- | ----------------------------------------------------------- | ------- |
| `-s, --search <text>` | Keep commands whose id, label or keywords contain this text | -       |
| `--json`              | Output as JSON (commands: id, label, keywords, shortcut)    | -       |

```bash
maestro-cli nav commands --search graph --json
```

## `maestro-cli nav run <command-id>`

Run one command palette command by id (list ids with `nav commands`)

| Option   | Description                            | Default |
| -------- | -------------------------------------- | ------- |
| `--json` | Output where the window landed as JSON | -       |

```bash
maestro-cli nav run <command-id>
```

## `maestro-cli nav file <query...>`

Open the file Fuzzy File Search ranks first for a name, on the agent in front

| Option   | Description                            | Default |
| -------- | -------------------------------------- | ------- |
| `--json` | Output where the window landed as JSON | -       |

```bash
maestro-cli nav file README.md
```

## `maestro-cli nav browse <address...>`

Point the browser tab in front at a URL or a search (opens a browser tab when none is in front)

| Option   | Description                            | Default |
| -------- | -------------------------------------- | ------- |
| `--json` | Output where the window landed as JSON | -       |

```bash
maestro-cli nav browse github.com
```

## `maestro-cli nav dismiss`

Close the modal on top, like Escape

A modal that asks before it closes (the Document Graph) is not reported as closed: the answer is `Nothing closed` with the question on top, and `moved` is false in JSON. Answer it with `nav press "Close Graph"`. A second `nav dismiss` cancels the question.

| Option   | Description                            | Default |
| -------- | -------------------------------------- | ------- |
| `--json` | Output where the window landed as JSON | -       |

```bash
maestro-cli nav dismiss
```

## `maestro-cli nav type <text...>`

Type into the box that has focus, or the composer of the tab in front when none has

A focused terminal is refused, because what lands in one can run. Use `send-terminal` for that.

| Option     | Description                                            | Default |
| ---------- | ------------------------------------------------------ | ------- |
| `--submit` | Then press that box's Enter (the composer's Send)      | -       |
| `--exact`  | Type the text as given, with no spaces added around it | -       |
| `--json`   | Output where the window landed as JSON                 | -       |

```bash
maestro-cli nav type "fix the flaky login test"
maestro-cli nav type "release notes" --submit
maestro-cli nav type "first line " --exact
```

## `maestro-cli nav erase <text...>`

Take text back off the end of the box `nav type` types into, only if it still ends with it

| Option   | Description                            | Default |
| -------- | -------------------------------------- | ------- |
| `--json` | Output where the window landed as JSON | -       |

```bash
maestro-cli nav erase "first line "
```

## `maestro-cli nav scroll <words...>`

Scroll one part of the window: [area] [direction] [amount] in any order, like `history down 10`, `chat up half`, `down 300px`, `tabs right 3`, `modal bottom`

| Option   | Description                                                                            | Default |
| -------- | -------------------------------------------------------------------------------------- | ------- |
| `--json` | Output as JSON (moved, scroll: area, position, max, percent, atTop, atBottom, movedBy) | -       |

```bash
maestro-cli nav scroll history down 10
maestro-cli nav scroll chat up half --json
maestro-cli nav scroll modal bottom
```

## `maestro-cli nav press [name...]`

Press what is on screen by the name it shows: an entry, a tab inside a modal, a button, a field, a choice of a dropdown

| Option        | Description                                                                                              | Default |
| ------------- | -------------------------------------------------------------------------------------------------------- | ------- |
| `--in <area>` | Look only in: left \| main \| right \| files \| history \| autorun \| tabs \| modal (opens a shut panel) | -       |
| `--nth <n>`   | Which one, when several share the name; with no name, which entry (a number or last)                     | -       |
| `--open`      | Also open what one click only selects, like a file in the Files panel                                    | -       |
| `--expand`    | Expand it, unless it is expanded already                                                                 | -       |
| `--collapse`  | Collapse it, unless it is collapsed already                                                              | -       |
| `--focus`     | Look among the fields only, and put the caret in one for `nav type`                                      | -       |
| `--confirm`   | Press a button that stops, deletes or publishes something                                                | -       |
| `--json`      | Output as JSON (moved, pressed: name, kind, area, selected, expanded, focused; modal)                    | -       |

```bash
maestro-cli nav press Anthropic Usage --in modal
maestro-cli nav press --nth 3 --in history
maestro-cli nav press src --expand --in files
maestro-cli nav press Search --focus --in modal
```

## `maestro-cli nav look [area...]`

Read what is on screen: where each part is scrolled to, and everything a press can name

| Option   | Description                                      | Default |
| -------- | ------------------------------------------------ | ------- |
| `--json` | Output as JSON (screen: modal, scrolls, targets) | -       |

```bash
maestro-cli nav look modal --json
```

## `maestro-cli nav stream`

Run gestures over one held-open connection: one per line on stdin (`scroll history down 10`, or a JSON request), one line of JSON out for each

| Option   | Description                     | Default |
| -------- | ------------------------------- | ------- |
| `--json` | Always on: every answer is JSON | -       |

```bash
echo "scroll history down 10" | maestro-cli nav stream
```

## `maestro-cli modal`

Show the user a report or a form you built, and get the answer back (style guide: maestro-cli prompts get \_agent-modals)

## `maestro-cli modal open [id]`

Open a modal. The answer comes back on stdout with --wait, else as a message in your tab

| Option                       | Description                                                                                                | Default |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------- | ------- |
| `--title <title>`            | The title, in the frame Maestro draws                                                                      | -       |
| `--body <json>`              | The content, as a JSON array of blocks                                                                     | -       |
| `--body-file <path>`         | Read the blocks from a file                                                                                | -       |
| `--markdown <text>`          | The content, as Markdown                                                                                   | -       |
| `--markdown-file <path>`     | Read the Markdown from a file                                                                              | -       |
| `--html-file <path>`         | The content, as an HTML page (sandboxed, no network, themed style kit)                                     | -       |
| `--data <json>`              | JSON the HTML page reads as maestro.data                                                                   | -       |
| `--data-file <path>`         | Read that JSON from a file                                                                                 | -       |
| `--size <size>`              | sm, md, lg, xl, or full (default: md)                                                                      | -       |
| `--action <id:label[:tone]>` | A footer button: its id is the action you get back. Tone: primary, neutral, danger (repeatable, at most 5) | `[]`    |
| `-a, --agent <id>`           | The agent it is from, for a call made outside an agent (an agent is always itself)                         | -       |
| `--wait`                     | Wait for the answer and print it (exit 1 when dismissed, 5 on timeout)                                     | -       |
| `--timeout <seconds>`        | With --wait: how long to wait. The modal stays open after it (default: no limit)                           | -       |
| `--background`               | Announce it and let the user open it when ready, instead of coming up                                      | -       |
| `--focus`                    | Bring it up by itself, once nothing else has the user's attention (default)                                | -       |
| `--json`                     | Output as JSON (for scripting)                                                                             | -       |

## `maestro-cli modal update <id>`

Change an open modal in place. What the user has entered stays

| Option                       | Description                                                                                                | Default |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------- | ------- |
| `--title <title>`            | A new title                                                                                                | -       |
| `--body <json>`              | The content, as a JSON array of blocks                                                                     | -       |
| `--body-file <path>`         | Read the blocks from a file                                                                                | -       |
| `--markdown <text>`          | The content, as Markdown                                                                                   | -       |
| `--markdown-file <path>`     | Read the Markdown from a file                                                                              | -       |
| `--html-file <path>`         | The content, as an HTML page (sandboxed, no network, themed style kit)                                     | -       |
| `--data <json>`              | JSON the HTML page reads as maestro.data                                                                   | -       |
| `--data-file <path>`         | Read that JSON from a file                                                                                 | -       |
| `--size <size>`              | sm, md, lg, xl, or full (default: md)                                                                      | -       |
| `--action <id:label[:tone]>` | A footer button: its id is the action you get back. Tone: primary, neutral, danger (repeatable, at most 5) | `[]`    |
| `--json`                     | Output as JSON (for scripting)                                                                             | -       |

## `maestro-cli modal close <id>`

Take a modal down without an answer

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

## `maestro-cli modal reopen <id>`

Bring back a modal that was dismissed, answered, or closed in the last day

| Option         | Description                                                                 | Default |
| -------------- | --------------------------------------------------------------------------- | ------- |
| `--background` | Announce it and let the user open it when ready, instead of coming up       | -       |
| `--focus`      | Bring it up by itself, once nothing else has the user's attention (default) | -       |
| `--json`       | Output as JSON (for scripting)                                              | -       |

## `maestro-cli modal list`

List the open modals

| Option     | Description                                                 | Default |
| ---------- | ----------------------------------------------------------- | ------- |
| `--recent` | Also list the ones that ended in the last day, newest first | -       |
| `--json`   | Output as JSON (for scripting)                              | -       |

## `maestro-cli modal result <id>`

Read how a modal ended, or that it is still open (kept for a day)

| Option                | Description                                       | Default |
| --------------------- | ------------------------------------------------- | ------- |
| `--wait`              | Wait for the answer first                         | -       |
| `--timeout <seconds>` | With --wait: how long to wait (default: no limit) | -       |
| `--json`              | Output as JSON (for scripting)                    | -       |

## `maestro-cli modal inspect <id>`

Save a PNG of a modal as the user sees it, and print what its page logged

| Option                | Description                    | Default |
| --------------------- | ------------------------------ | ------- |
| `-o, --output <path>` | Where to save the PNG          | -       |
| `--json`              | Output as JSON (for scripting) | -       |

## `maestro-cli session`

Inspect open desktop tabs and their conversation history

## `maestro-cli session list`

List open desktop AI tabs and their tab/session IDs

| Option             | Description                                                                                            | Default |
| ------------------ | ------------------------------------------------------------------------------------------------------ | ------- |
| `--include-hidden` | Also list hidden tabs (consults) the tab bar does not show                                             | -       |
| `--hidden`         | List only hidden tabs (consults and other tabs the tab bar does not show)                              | -       |
| `--all`            | List every tab, visible, hidden, and orphaned (no tab-strip slot), with a visibility field             | -       |
| `--type <kind>`    | Which tabs: ai (default), file, browser, terminal, or all. Non-AI tabs are listed under "tabs" in JSON | `"ai"`  |
| `--json`           | Output as JSON (for scripting)                                                                         | -       |

```bash
maestro-cli session list --json
```

## `maestro-cli session show <tab-id>`

Print conversation history for a desktop tab

| Option                | Description                                                          | Default |
| --------------------- | -------------------------------------------------------------------- | ------- |
| `--since <timestamp>` | Only return messages after this timestamp (ISO-8601 or epoch ms/sec) | -       |
| `--tail <n>`          | Only return the last N messages (applied after --since)              | -       |
| `--json`              | Output as JSON (for scripting); default is a formatted transcript    | -       |

```bash
maestro-cli session show <tab-id> --tail 20
```

## `maestro-cli timeline`

Show what happened, oldest first: agent turns, user actions in Maestro, commits

| Option             | Description                                              | Default |
| ------------------ | -------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent GUID or name (default: calling agent)              | -       |
| `--global`         | Read every agent instead of the calling agent            | -       |
| `--since <time>`   | Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default 1d)  | -       |
| `--until <time>`   | End (default now)                                        | -       |
| `--sources <list>` | Comma list of sources (default history,journey,git)      | -       |
| `--tail <n>`       | Only the newest N events (default 30)                    | -       |
| `--per-source <n>` | Only the newest N events of each source (default 15)     | -       |
| `--grep <text>`    | Only events whose line matches (regex, case-insensitive) | -       |
| `--json`           | Output as JSON (for scripting)                           | -       |

```bash
maestro-cli timeline
maestro-cli timeline --agent <agent-id> --since 1w
maestro-cli timeline --global --since 1h
```

## `maestro-cli timeline show <entry>`

Show one agent turn in full (its reply, tab, and timing) by an [entry &lt;id>] handle

| Option             | Description                                     | Default |
| ------------------ | ----------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent GUID or name (default: calling agent)     | -       |
| `--global`         | Search every agent instead of the calling agent | -       |
| `--json`           | Output as JSON (for scripting)                  | -       |

```bash
maestro-cli timeline show <entry-id> --agent <agent-id>
```

## `maestro-cli journey`

Show what the user did in Maestro: files opened/saved/renamed, pages browsed

| Option                | Description                                                           | Default |
| --------------------- | --------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`    | Agent ID or name (default: every agent)                               | -       |
| `--since <timestamp>` | Only entries at or after this time (ISO-8601 or epoch ms/sec)         | -       |
| `--tail <n>`          | Only the newest N entries per agent (applied after the other filters) | -       |
| `--kind <kinds>`      | Comma list of kinds, e.g. file.save,browser.navigate                  | -       |
| `--json`              | Output as JSON (for scripting)                                        | -       |

```bash
maestro-cli journey --agent <agent-id> --kind file.save --tail 10
```

## `maestro-cli drafts`

List, edit, send or delete unsent draft messages across agents

## `maestro-cli drafts list`

List every unsent draft, agent by agent

| Option             | Description                    | Default |
| ------------------ | ------------------------------ | ------- |
| `-a, --agent <id>` | Only list drafts in this agent | -       |
| `--json`           | Output as JSON                 | -       |

```bash
maestro-cli drafts list --json
```

## `maestro-cli drafts edit <tab-id> <text>`

Replace a draft's text (accepts a unique tab id prefix; images and picks stay)

| Option             | Description                     | Default |
| ------------------ | ------------------------------- | ------- |
| `-a, --agent <id>` | Agent that owns the tab         | -       |
| `--json`           | Output the edited draft as JSON | -       |

```bash
maestro-cli drafts edit <tab-id> "Rerun the failing test" --agent <agent-id>
```

## `maestro-cli drafts attach <tab-id> <files...>`

Upload local files to an SSH-linked station and add the returned paths to an AI draft

| Option               | Description                                | Default |
| -------------------- | ------------------------------------------ | ------- |
| `-a, --agent <id>`   | Local Linked Station agent ID              | -       |
| `--placement <mode>` | temporary or project (required)            | -       |
| `--json`             | Output paths and any upload errors as JSON | -       |

```bash
maestro-cli drafts attach <tab-id> ./screenshot.png --agent <agent-id> --placement temporary
```

## `maestro-cli drafts send [tab-ids...]`

Send drafts to their own tabs, queued behind any work the agent has

| Option             | Description                               | Default |
| ------------------ | ----------------------------------------- | ------- |
| `--all`            | Send every draft (of --agent, when given) | -       |
| `-a, --agent <id>` | Only act on drafts in this agent          | -       |
| `--json`           | Output as JSON                            | -       |

```bash
maestro-cli drafts send <tab-id>
maestro-cli drafts send --all --agent <agent-id>
```

## `maestro-cli drafts delete [tab-ids...]`

Discard drafts: their text, staged images and Design Mode picks

| Option             | Description                                 | Default |
| ------------------ | ------------------------------------------- | ------- |
| `--all`            | Delete every draft (of --agent, when given) | -       |
| `-a, --agent <id>` | Only act on drafts in this agent            | -       |
| `--json`           | Output as JSON                              | -       |

```bash
maestro-cli drafts delete <tab-id>
maestro-cli drafts delete --all
```

## `maestro-cli group-chat`

Start, message, and inspect group chats in the desktop app

## `maestro-cli group-chat start <name>`

Create a group chat and send its moderator the opening message

| Option                        | Description                                                                        | Default |
| ----------------------------- | ---------------------------------------------------------------------------------- | ------- |
| `-p, --participant <agent>`   | Participant agent ID or name (repeatable; at least one)                            | `[]`    |
| `--moderator <agent-type>`    | Moderator agent type (e.g. claude-code); defaults to the first participant's type  | -       |
| `--moderator-ssh-remote <id>` | Run the moderator on this SSH remote (ID or unique prefix) instead of this machine | -       |
| `-m, --message <text>`        | Opening message for the moderator (defaults to the name)                           | -       |
| `--message-file <path>`       | Read the opening message from a file                                               | -       |
| `--json`                      | Output as JSON (for scripting)                                                     | -       |

```bash
maestro-cli group-chat start "API review" --participant <agent-id> --participant <agent-id> --message "Review the new endpoint"
```

## `maestro-cli group-chat send <chat> [message]`

Send a message to a group chat (ID, ID prefix, or name); refused while busy

| Option                  | Description                    | Default |
| ----------------------- | ------------------------------ | ------- |
| `--message-file <path>` | Read the message from a file   | -       |
| `--json`                | Output as JSON (for scripting) | -       |

```bash
maestro-cli group-chat send <chat> "Summarize where you landed"
```

## `maestro-cli group-chat steer <chat> [message]`

Type a message into the round running in a group chat instead of waiting for it to end

| Option                  | Description                                                   | Default |
| ----------------------- | ------------------------------------------------------------- | ------- |
| `--message-file <path>` | Read the message from a file                                  | -       |
| `--item <queued-id>`    | Steer a message already in the chat queue (ids are in status) | -       |
| `--read-only`           | Only steer new text when the running round is read-only       | -       |
| `--json`                | Output as JSON (for scripting)                                | -       |

```bash
maestro-cli group-chat steer <chat> "Focus on the failing test"
```

## `maestro-cli group-chat edit <chat> [message]`

Replace the text of a message waiting in a group chat queue (keeps its images)

| Option                  | Description                                    | Default |
| ----------------------- | ---------------------------------------------- | ------- |
| `--item <queued-id>`    | The queued message to edit (ids are in status) | -       |
| `--message-file <path>` | Read the new text from a file                  | -       |
| `--json`                | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli group-chat edit <chat> --item <queued-id> "Also cover the Windows path"
```

## `maestro-cli group-chat status <chat>`

Show a group chat's state, participants, and latest messages

| Option       | Description                                               | Default |
| ------------ | --------------------------------------------------------- | ------- |
| `--tail <n>` | How many recent messages to print (default 5; 0 for none) | -       |
| `--json`     | Output as JSON (for scripting)                            | -       |

```bash
maestro-cli group-chat status <chat> --tail 10
```

## `maestro-cli group-chat list`

List group chats and whether each is busy

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--all`  | Include archived chats         | -       |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli group-chat list --json
```

## `maestro-cli group-chat stop <chat>`

Stop a group chat's moderator and participants

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli group-chat stop <chat>
```

## `maestro-cli group-chat workflow <chat>`

Show a group chat's staged workflow run; --approve starts its plan, --cancel ends it, --dismiss hides a finished run's banner

| Option      | Description                                                      | Default |
| ----------- | ---------------------------------------------------------------- | ------- |
| `--approve` | Approve the plan waiting for approval (sends the moderator "go") | -       |
| `--cancel`  | Cancel the workflow that is running or waiting for approval      | -       |
| `--dismiss` | Dismiss a finished (complete or failed) run's banner in the chat | -       |
| `--json`    | Output as JSON (for scripting)                                   | -       |

```bash
maestro-cli group-chat workflow <chat> --json
maestro-cli group-chat workflow <chat> --approve
maestro-cli group-chat workflow <chat> --cancel
```

## `maestro-cli group-chat stage <chat> [stage]`

Show a workflow's stages in full (or one: its number, ID, or name), or change a stage that has not started

| Option                      | Description                                                          | Default |
| --------------------------- | -------------------------------------------------------------------- | ------- |
| `--name <text>`             | Rename the stage                                                     | -       |
| `--agent <name>`            | Give the stage to this participant (repeatable; replaces its agents) | `[]`    |
| `--mode <mode>`             | How several agents work: serial or parallel                          | -       |
| `--instruction <text>`      | What the agents do in the stage                                      | -       |
| `--instruction-file <path>` | Read the instruction from a file                                     | -       |
| `--expects <text>`          | What the stage hands to the next one (empty clears it)               | -       |
| `--auto-run <agent>`        | Start this participant's Auto Run in the stage (replaces its agents) | -       |
| `--auto-run-file <file>`    | With --auto-run: the document to run                                 | -       |
| `--add`                     | Add a stage with the fields above (at the end, or --at)              | -       |
| `--at <number>`             | With --add: the place of the new stage in the plan                   | -       |
| `--move <number>`           | Move the stage to this place in the plan                             | -       |
| `--remove`                  | Remove the stage                                                     | -       |
| `--json`                    | Output as JSON (for scripting)                                       | -       |

## `maestro-cli group-chat add <chat> <agent>`

Add an agent (ID, ID prefix, or name) to a group chat without an @mention; linked by ID

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli group-chat add <chat> <agent-id>
```

## `maestro-cli group-chat archive <chat>`

Archive a group chat (stops its moderator and participants); --restore brings it back

| Option      | Description                    | Default |
| ----------- | ------------------------------ | ------- |
| `--restore` | Unarchive the chat instead     | -       |
| `--json`    | Output as JSON (for scripting) | -       |

```bash
maestro-cli group-chat archive <chat>
maestro-cli group-chat archive <chat> --restore
```

## `maestro-cli group-chat unread <chat>`

Mark a group chat unread (the red dot on its Left Bar row)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli group-chat unread <chat>
```

## `maestro-cli group-chat read <chat>`

Clear a group chat's unread dot

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli group-chat read <chat> --json
```

## `maestro-cli open-file <file-path>`

Open a file as a preview tab in the Maestro desktop app (audio and video play in the floating media player instead; an http(s) URL to an MP4 or audio file streams in the player; a folder is revealed in the Files panel)

| Option             | Description                                                                                               | Default |
| ------------------ | --------------------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Target agent (defaults to the agent owning this shell or terminal tab, else the file path's owning agent) | -       |
| `--background`     | Open the preview tab without changing anything currently rendered, on any agent                           | -       |
| `--focus`          | Switch to the file after opening it (default)                                                             | -       |
| `--no-switch`      | Don't switch to the target agent, but still activate the tab there                                        | -       |
| `--queue`          | Audio/video only: add to the media player queue and show the player without starting playback             | -       |
| `--heading <text>` | Markdown only: land on this heading, by its text or slug (fails if the file has no such heading)          | -       |
| `--chat`           | Open the preview's Document Chat panel too (a file with text; not with --background)                      | -       |
| `--json`           | Output as JSON (for scripting)                                                                            | -       |

```bash
maestro-cli open-file ./README.md --agent <agent-id> --background
maestro-cli open-file ./README.md --chat
```

## `maestro-cli open-visualization <path>`

Open a Codex visualize fragment in the system browser as a standalone page (Codex's own shell around the sandboxed frame), as the inline frame's Open in browser button does

| Option                | Description                                                                                                                                 | Default |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`    | Agent whose CODEX_HOME supplies the visualize plugin (defaults to the agent owning this shell, else the path's owning agent, else ~/.codex) | -       |
| `--title <title>`     | Page title (default: from the file name, as render.py titles it)                                                                            | -       |
| `-o, --output <file>` | Write the page here instead of the default temp file (~ expanded)                                                                           | -       |
| `--no-open`           | Only write the page; do not open a browser                                                                                                  | -       |
| `--json`              | Output as JSON (for scripting)                                                                                                              | -       |

```bash
maestro-cli open-visualization <path> --agent <agent-id>
```

## `maestro-cli open-graph [paths...]`

Open the Document Graph over specific markdown files or a directory

| Option             | Description                                                                                          | Default |
| ------------------ | ---------------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Target agent (defaults to the agent owning this shell or terminal tab, else the path's owning agent) | -       |
| `--focus <path>`   | Center the graph on this document (default: the most-linked one)                                     | -       |
| `--json`           | Output as JSON (for scripting)                                                                       | -       |

```bash
maestro-cli open-graph ./docs --agent <agent-id>
```

## `maestro-cli open-browser <url>`

Open a URL as a browser tab in the Maestro desktop app (http(s), file://, or a path to a local .html/.htm file)

| Option             | Description                                                                                                   | Default |
| ------------------ | ------------------------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Target agent by ID (defaults to active)                                                                       | -       |
| `--background`     | Create the tab without focusing it or switching agents (use for agent research, then close-browser when done) | -       |
| `--focus`          | Switch to the browser tab after opening it (default)                                                          | -       |
| `--json`           | Output as JSON (for scripting)                                                                                | -       |

```bash
maestro-cli open-browser https://example.com --agent <agent-id> --background
```

## `maestro-cli open [surface]`

Open a Maestro modal or dashboard (use --list to see every surface)

| Option                | Description                                                                                              | Default |
| --------------------- | -------------------------------------------------------------------------------------------------------- | ------- |
| `-t, --tab <tab>`     | Deep-link to a tab within the surface                                                                    | -       |
| `--sub-tab <sub-tab>` | Deep-link to a tab inside that tab (needs --tab)                                                         | -       |
| `-g, --group <id>`    | Open the surface on one agent group (Delegation Graph, Group Settings)                                   | -       |
| `-a, --agent <id>`    | Open one agent's surface for this agent (Edit Agent, Delegation Graph, Sketch Books, Continuity Preview) | -       |
| `--persona <id>`      | Deep-link to a persona dossier (crew surface only)                                                       | -       |
| `--list`              | List every openable surface, its tabs, and its shortcut                                                  | -       |
| `--json`              | Output as JSON (for scripting)                                                                           | -       |

```bash
maestro-cli open --list
maestro-cli open settings --tab models --sub-tab library
maestro-cli open delegation-graph --group <group-id>
maestro-cli open agent-settings --agent <agent-id> --tab peers
maestro-cli open sketch-books --agent <agent-id>
maestro-cli open continuity-preview --agent <agent-id>
maestro-cli open group-settings --group <group-id> --tab lifecycle
```

## `maestro-cli image`

List and save images pasted into a Maestro chat

## `maestro-cli image list`

List images pasted into an agent's conversation, newest first

| Option               | Description                               | Default |
| -------------------- | ----------------------------------------- | ------- |
| `-a, --agent <id>`   | Only this agent (defaults to every agent) | -       |
| `-t, --tab <tab-id>` | Only this AI tab                          | -       |
| `--limit <n>`        | Maximum images to show (default: 20)      | -       |
| `--json`             | Output as JSON (for scripting)            | -       |

```bash
maestro-cli image list --agent <agent-id> --limit 10
```

## `maestro-cli image save [target]`

Save a pasted image to disk (target: index, handle, or "latest")

| Option                | Description                                                       | Default |
| --------------------- | ----------------------------------------------------------------- | ------- |
| `-a, --agent <id>`    | Only this agent (defaults to every agent)                         | -       |
| `-t, --tab <tab-id>`  | Only this AI tab                                                  | -       |
| `-o, --output <path>` | File or directory to write (default: a generated name in the cwd) | -       |
| `--all`               | Save every image in scope instead of just the newest              | -       |
| `--force`             | Overwrite an existing file named by --output                      | -       |
| `--json`              | Output as JSON (for scripting)                                    | -       |

```bash
maestro-cli image save latest --output ./screenshot.png
```

## `maestro-cli close-browser <tab-id>`

Close a browser tab in the Maestro desktop app (owning agent resolved by tab ID)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli close-browser <tab-id>
```

## `maestro-cli browser-pick <tab>`

Add an element or a region of a browser tab to the agent's message, as Design Mode does (tab: id from open-browser, or browser:N)

| Option                 | Description                                                                                              | Default |
| ---------------------- | -------------------------------------------------------------------------------------------------------- | ------- |
| `-s, --selector <css>` | CSS selector of the element (the first match is used)                                                    | -       |
| `--rect <x,y,w,h>`     | Pick a region: x,y,width,height in viewport CSS px                                                       | -       |
| `--note <text>`        | Note added under the pick, as typed in the pick card                                                     | -       |
| `-a, --agent <id>`     | Agent that owns the tab (defaults to active)                                                             | -       |
| `--ai-tab <tab-id>`    | AI tab the pick goes to (exact or unique prefix, or new to open one; default: the agent's active AI tab) | -       |
| `--background`         | Add it without switching the view to the AI tab                                                          | -       |
| `--focus`              | Switch to the AI tab the pick lands in (default)                                                         | -       |
| `--queue`              | Queue it as its own message instead of a chip                                                            | -       |
| `--json`               | Output as JSON (for scripting)                                                                           | -       |

```bash
maestro-cli browser-pick browser:1 --selector "main h1" --note "Make this larger"
```

## `maestro-cli browser-picks`

List the Design Mode chips waiting in an agent's composer, edit one's note, or remove one

| Option              | Description                                                                               | Default |
| ------------------- | ----------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`  | Agent whose composer holds the chips (defaults to active)                                 | -       |
| `--ai-tab <tab-id>` | AI tab whose chips to act on (exact or unique prefix; default: the agent's active AI tab) | -       |
| `--edit <pickId>`   | Replace this chip's note (with --note)                                                    | -       |
| `--note <text>`     | The new note for --edit (an empty string clears it)                                       | -       |
| `--remove <pickId>` | Remove this chip (id from the list, or from browser-pick)                                 | -       |
| `--json`            | Output as JSON (for scripting)                                                            | -       |

```bash
maestro-cli browser-picks --agent <agent-id> --json
maestro-cli browser-picks --agent <agent-id> --edit <pick-id> --note "Make this larger"
maestro-cli browser-picks --agent <agent-id> --remove <pick-id>
```

## `maestro-cli browser-viewport <tab> [preset]`

Set or read the width a browser tab shows its page at (preset: fit, desktop, laptop, tablet, phone; omit to read). tab: id from open-browser, or browser:N

| Option             | Description                                  | Default |
| ------------------ | -------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent that owns the tab (defaults to active) | -       |
| `--json`           | Output as JSON (for scripting)               | -       |

```bash
maestro-cli browser-viewport browser:1 phone --agent <agent-id>
maestro-cli browser-viewport browser:1 --json
```

## `maestro-cli browser-tunnel`

Show the machine a remote or hosted agent's browser tabs load through, and whether it is reachable. Switch it with update-agent --browser-tunnel

| Option             | Description                               | Default |
| ------------------ | ----------------------------------------- | ------- |
| `-a, --agent <id>` | Agent to look at (defaults to active)     | -       |
| `--retry`          | Connect again now and wait for the result | -       |
| `--json`           | Output as JSON (for scripting)            | -       |

```bash
maestro-cli browser-tunnel --agent <agent-id> --json
maestro-cli browser-tunnel --agent <agent-id> --retry
```

## `maestro-cli open-terminal`

Open a new terminal tab in the Maestro desktop app

| Option                | Description                                                                                     | Default |
| --------------------- | ----------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`    | Target agent by ID (defaults to active)                                                         | -       |
| `--cwd <path>`        | Working directory for the terminal (must be within the agent's cwd)                             | -       |
| `--shell <shell>`     | Shell binary to use (default: zsh)                                                              | -       |
| `--name <name>`       | Display name for the tab                                                                        | -       |
| `--command <command>` | Command to run in the terminal (kept as the startup command, so it re-runs if the tab restarts) | -       |
| `--background`        | Create the tab without moving the view (agent and tab stay put)                                 | -       |
| `--input-required`    | Notify the user that this terminal needs human input                                            | -       |
| `--focus`             | Switch to the terminal tab after opening it (default)                                           | -       |
| `--json`              | Output as JSON (for scripting)                                                                  | -       |

```bash
maestro-cli open-terminal --agent <agent-id> --name "Dev server" --command "npm run dev" --background
```

## `maestro-cli send-terminal [command]`

Run a command in an existing Maestro terminal tab

| Option               | Description                                                               | Default |
| -------------------- | ------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`   | Target agent by ID (defaults to active)                                   | -       |
| `--tab <id-or-name>` | Terminal tab ID or display name (defaults to the agent's active terminal) | -       |
| `--control <letter>` | Send a control character instead of a command (e.g. C for Ctrl-C)         | -       |
| `--no-enter`         | Type the command without pressing Enter                                   | -       |
| `--json`             | Output as JSON (for scripting)                                            | -       |

```bash
maestro-cli send-terminal --tab "Dev server" "npm run build"
maestro-cli send-terminal --tab "Dev server" --control C
```

## `maestro-cli read-terminal`

Read a Maestro terminal tab's output

| Option               | Description                                                               | Default |
| -------------------- | ------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`   | Target agent by ID (defaults to active)                                   | -       |
| `--tab <id-or-name>` | Terminal tab ID or display name (defaults to the agent's active terminal) | -       |
| `--tail <n>`         | Return only the last N lines (default: 200)                               | -       |
| `--json`             | Output as JSON (for scripting)                                            | -       |

```bash
maestro-cli read-terminal --tab "Dev server" --tail 50
```

## `maestro-cli refresh-files`

Refresh the file tree in the Maestro desktop app (never moves the view)

| Option             | Description                                                               | Default |
| ------------------ | ------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Target agent by ID (defaults to active)                                   | -       |
| `--background`     | Accepted and ignored: this refresh never moves the view or shows a notice | -       |
| `--json`           | Output as JSON (for scripting)                                            | -       |

```bash
maestro-cli refresh-files --agent <agent-id>
```

## `maestro-cli files-root [directory]`

Show or set which directory an agent's Files panel lists: its working directory or one of its Additional Directories (view only; never moves the view)

| Option             | Description                                                              | Default |
| ------------------ | ------------------------------------------------------------------------ | ------- |
| `-a, --agent <id>` | Target agent by ID (defaults to active)                                  | -       |
| `--main`           | Show the working directory again                                         | -       |
| `--background`     | Accepted and ignored: this switch never moves the view or shows a notice | -       |
| `--json`           | Output as JSON (for scripting)                                           | -       |

```bash
maestro-cli files-root --agent <agent-id>
maestro-cli files-root ~/Projects/shared-lib --agent <agent-id>
maestro-cli files-root --main --agent <agent-id>
```

## `maestro-cli refresh-auto-run`

Refresh Auto Run documents in the Maestro desktop app

| Option             | Description                                             | Default |
| ------------------ | ------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Target agent by ID (defaults to active)                 | -       |
| `--background`     | Refresh without switching to the target agent (default) | -       |
| `--focus`          | Switch to the target agent while refreshing             | -       |
| `--json`           | Output as JSON (for scripting)                          | -       |

```bash
maestro-cli refresh-auto-run --agent <agent-id>
```

## `maestro-cli auto-run <docs...>`

Configure and optionally launch an auto-run with documents

| Option                            | Description                                                                                                                                                      | Default |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`                | Target agent by ID (use "maestro-cli list agents" to find IDs)                                                                                                   | -       |
| `-p, --prompt <text>`             | Custom prompt for the auto-run                                                                                                                                   | -       |
| `--loop`                          | Enable looping                                                                                                                                                   | -       |
| `--max-loops <n>`                 | Maximum loop count (implies --loop)                                                                                                                              | -       |
| `--save-as <name>`                | Save as a playbook with this name (don't launch)                                                                                                                 | -       |
| `--launch`                        | Start the auto-run immediately (default: just configure)                                                                                                         | -       |
| `--queue`                         | Launch now if the agent is idle, otherwise queue behind its current Auto Run (implies --launch; list with auto-run-queue)                                        | -       |
| `--reset-on-completion`           | Enable reset-on-completion for all documents                                                                                                                     | -       |
| `--worktree`                      | Run the auto-run inside a git worktree (requires --launch, --branch, --worktree-path)                                                                            | -       |
| `--branch <name>`                 | Branch name for the worktree (created if it does not exist)                                                                                                      | -       |
| `--base-branch <name>`            | Ref the new branch should be based on when it does not yet exist (e.g. "rc" or "main"). Defaults to the main repo HEAD.                                          | -       |
| `--worktree-path <path>`          | Filesystem path for the worktree (must be a sibling of the repo)                                                                                                 | -       |
| `--create-pr`                     | Open a GitHub PR when the auto-run completes successfully                                                                                                        | -       |
| `--pr-target-branch <branch>`     | Target branch for the PR (defaults to the repo default branch)                                                                                                   | -       |
| `--per-document`                  | One agent turn per document instead of one per task                                                                                                              | -       |
| `--no-auto-resume`                | Stay paused after an agent error                                                                                                                                 | -       |
| `--auto-resume-after <minutes>`   | Minutes between auto-resume attempts                                                                                                                             | -       |
| `--max-auto-resumes <n>`          | Auto-resume attempt ceiling                                                                                                                                      | -       |
| `--model <model>`                 | Model to use for this run only, overriding the agent's configured default                                                                                        | -       |
| `--effort <effort>`               | Reasoning effort for this run only, overriding the agent's configured default                                                                                    | -       |
| `--ignore-model-hints`            | Ignore MAESTRO:MODEL markers in the documents and run every task at --model/--effort (or the agent default)                                                      | -       |
| `--model-source <target>`         | Where this run's model runs, overriding the agent's model source: &lt;source id>:&lt;model> (a Local Models source), or "provider" for the provider's own models | -       |
| `--model-source-context <tokens>` | Context size for the model named by --model-source (default: what the source reports, or the agent's own when it is the same source and model)                   | -       |
| `--background`                    | Do not show the notices a --worktree launch raises while it sets up (errors still show)                                                                          | -       |
| `--focus`                         | Show those notices (default)                                                                                                                                     | -       |
| `--json`                          | Output as JSON (for scripting)                                                                                                                                   | -       |

```bash
maestro-cli auto-run ./phase-01.md ./phase-02.md --agent <agent-id> --launch
maestro-cli auto-run ./phase-01.md --agent <agent-id> --save-as "Release prep"
maestro-cli auto-run ./phase-01.md --agent <agent-id> --launch --model-source <source-id>:<model>
maestro-cli auto-run ./phase-02.md --agent <agent-id> --queue
```

## `maestro-cli auto-run-queue`

List the Auto Runs queued behind an agent's current run, or remove, clear, or resume them

| Option               | Description                                                                                        | Default |
| -------------------- | -------------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`   | Target agent ID (list: omit to show every agent with a queue)                                      | -       |
| `--remove <queueId>` | Remove one queued run by its queue ID (or a unique prefix)                                         | -       |
| `--clear`            | Remove every queued run for the agent                                                              | -       |
| `--resume`           | Release a held queue (after a Stop or a failed launch) and start the next run if the agent is idle | -       |
| `--json`             | Output as JSON (for scripting)                                                                     | -       |

```bash
maestro-cli auto-run-queue --json
maestro-cli auto-run-queue --agent <agent-id> --remove <queue-id>
```

## `maestro-cli stop-auto-run`

Stop the active Auto Run for an agent (on a run already stopping, end it now)

| Option             | Description                    | Default |
| ------------------ | ------------------------------ | ------- |
| `-a, --agent <id>` | Target agent ID                | -       |
| `--json`           | Output as JSON (for scripting) | -       |

```bash
maestro-cli stop-auto-run --agent <agent-id>
```

## `maestro-cli resume-auto-run`

Resume an Auto Run that paused on an error

| Option             | Description                    | Default |
| ------------------ | ------------------------------ | ------- |
| `-a, --agent <id>` | Target agent ID                | -       |
| `--json`           | Output as JSON (for scripting) | -       |

```bash
maestro-cli resume-auto-run --agent <agent-id>
```

## `maestro-cli skip-auto-run`

Skip the current document of an error-paused Auto Run and continue

| Option             | Description                    | Default |
| ------------------ | ------------------------------ | ------- |
| `-a, --agent <id>` | Target agent ID                | -       |
| `--json`           | Output as JSON (for scripting) | -       |

```bash
maestro-cli skip-auto-run --agent <agent-id>
```

## `maestro-cli abort-auto-run`

Abort an error-paused Auto Run (on a run already stopping, end it now)

| Option             | Description                    | Default |
| ------------------ | ------------------------------ | ------- |
| `-a, --agent <id>` | Target agent ID                | -       |
| `--json`           | Output as JSON (for scripting) | -       |

```bash
maestro-cli abort-auto-run --agent <agent-id>
```

## `maestro-cli reset-auto-run-tasks <filename>`

Reset all completed [x] tasks back to [ ] in an Auto Run document

| Option             | Description                    | Default |
| ------------------ | ------------------------------ | ------- |
| `-a, --agent <id>` | Target agent ID                | -       |
| `--json`           | Output as JSON (for scripting) | -       |

```bash
maestro-cli reset-auto-run-tasks phase-01.md --agent <agent-id>
```

## `maestro-cli auto-run-status`

Show whether an Auto Run is active and its document/task progress

| Option             | Description                    | Default |
| ------------------ | ------------------------------ | ------- |
| `-a, --agent <id>` | Target agent ID                | -       |
| `--json`           | Output as JSON (for scripting) | -       |

```bash
maestro-cli auto-run-status --agent <agent-id> --json
```

## `maestro-cli auto-run-folder <path>`

Point an agent at a different Auto Run folder (relative paths resolve against this shell's cwd)

| Option             | Description                    | Default |
| ------------------ | ------------------------------ | ------- |
| `-a, --agent <id>` | Target agent ID                | -       |
| `--json`           | Output as JSON (for scripting) | -       |

```bash
maestro-cli auto-run-folder ~/playbooks --agent <agent-id>
```

## `maestro-cli autorun`

Read finished Auto Runs

## `maestro-cli autorun programme [run]`

Show a finished Auto Run as a theatre programme (the newest run when no id is given)

| Option               | Description                                                                                            | Default |
| -------------------- | ------------------------------------------------------------------------------------------------------ | ------- |
| `-a, --agent <id>`   | Only runs of this agent (default: every agent)                                                         | -       |
| `-o, --output <png>` | Also draw the programme image and write it to this PNG path (needs Maestro running)                    | -       |
| `--queue`            | List the finished runs waiting in the review queue, with the one on screen (needs Maestro running)     | -       |
| `--step <direction>` | Move the review to the next or prev run in the queue, as the arrows do (needs Maestro running)         | -       |
| `--dismiss`          | Take the run out of the review queue (the one under review when no id is given; needs Maestro running) | -       |
| `--dismiss-all`      | Empty the review queue, or with -a only that agent's runs (needs Maestro running)                      | -       |
| `--json`             | Output the programme as JSON                                                                           | -       |

```bash
maestro-cli autorun programme --agent <agent-id> --json
maestro-cli autorun programme <run-id> --output ~/Desktop/programme.png
```

## `maestro-cli auto-drive`

The reply filter an agent writes from its Auto Drive instructions

## `maestro-cli auto-drive filter`

Show the filter that picks which replies the Auto Drive model reads, or have the agent write it again

| Option             | Description                                                                                   | Default |
| ------------------ | --------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent whose filter to read                                                                    | -       |
| `--regenerate`     | Have the agent write another; the current one stays in use until the new one passes its tests | -       |
| `--json`           | Output the state, the patterns and their test replies as JSON                                 | -       |

```bash
maestro-cli auto-drive filter --agent <agent-id>
maestro-cli auto-drive filter --agent <agent-id> --regenerate
```

## `maestro-cli steer-auto-run`

Course-correct a running Auto Run without stopping it

## `maestro-cli steer-auto-run send <note>`

Send a steering note; it is delivered at the start of the next task

| Option             | Description                                                       | Default |
| ------------------ | ----------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent whose Auto Run to steer                                     | -       |
| `--background`     | Queue it without flashing the "Steering note queued" confirmation | -       |
| `--focus`          | Show the confirmation flash (the default)                         | -       |
| `--json`           | Output the stored note as JSON                                    | -       |

```bash
maestro-cli steer-auto-run send "Keep the public API unchanged" --agent <agent-id>
```

## `maestro-cli steer-auto-run list`

Show the notes still waiting, and each delivered note with its task reply

| Option             | Description                                                       | Default |
| ------------------ | ----------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent whose steering notes to read                                | -       |
| `--background`     | Accepted and ignored: reading the notes changes nothing on screen | -       |
| `--focus`          | Accepted and ignored: reading the notes changes nothing on screen | -       |
| `--json`           | Output as JSON, including each full reply                         | -       |

```bash
maestro-cli steer-auto-run list --agent <agent-id>
```

## `maestro-cli steer-auto-run cancel <note-id>`

Take back a note no task has read yet (accepts a unique id prefix)

| Option             | Description                                              | Default |
| ------------------ | -------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent that holds the note                                | -       |
| `--background`     | Accepted and ignored: cancelling a note raises no notice | -       |
| `--focus`          | Accepted and ignored: cancelling a note raises no notice | -       |
| `--json`           | Output the cancelled note as JSON                        | -       |

```bash
maestro-cli steer-auto-run cancel <note-id> --agent <agent-id>
```

## `maestro-cli steer-auto-run dismiss <delivery-id>`

Clear a delivered note and its task reply from the record (accepts a unique id prefix)

| Option             | Description                                              | Default |
| ------------------ | -------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent that holds the delivered note                      | -       |
| `--background`     | Accepted and ignored: dismissing a note raises no notice | -       |
| `--focus`          | Accepted and ignored: dismissing a note raises no notice | -       |
| `--json`           | Output the dismissed delivery as JSON                    | -       |

```bash
maestro-cli steer-auto-run dismiss <delivery-id> --agent <agent-id>
```

## `maestro-cli diff-review`

Pin review comments to lines of an agent's git diff and send them as one review

## `maestro-cli diff-review list`

Show the pending comments, flagging any whose lines changed since

| Option             | Description                                                      | Default |
| ------------------ | ---------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent whose diff is being reviewed                               | -       |
| `--background`     | Accepted and ignored: listing comments changes nothing on screen | -       |
| `--focus`          | Accepted and ignored: listing comments changes nothing on screen | -       |
| `--json`           | Output as JSON                                                   | -       |

```bash
maestro-cli diff-review list --agent <agent-id> --json
```

## `maestro-cli diff-review add <path> <lines> <comment>`

Pin a comment to path:lines of the current diff (lines: 12 or 12-14)

| Option             | Description                                                 | Default |
| ------------------ | ----------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent whose diff is being reviewed                          | -       |
| `--side <side>`    | Which version the line numbers are in: new (default) or old | `"new"` |
| `--background`     | Accepted and ignored: adding a comment raises no notice     | -       |
| `--focus`          | Accepted and ignored: adding a comment raises no notice     | -       |
| `--json`           | Output the new comment as JSON                              | -       |

```bash
maestro-cli diff-review add src/app.ts 12-18 "Handle the empty case" --agent <agent-id>
```

## `maestro-cli diff-review edit <comment-id> <comment>`

Reword a pending comment, keeping its id and lines (accepts a unique id prefix)

| Option             | Description                                              | Default |
| ------------------ | -------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent whose diff is being reviewed                       | -       |
| `--background`     | Accepted and ignored: editing a comment raises no notice | -       |
| `--focus`          | Accepted and ignored: editing a comment raises no notice | -       |
| `--json`           | Output the updated comment as JSON                       | -       |

```bash
maestro-cli diff-review edit <comment-id> "Handle the empty list too" --agent <agent-id>
```

## `maestro-cli diff-review remove <comment-id>`

Drop one pending comment (accepts a unique id prefix)

| Option             | Description                                               | Default |
| ------------------ | --------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent whose diff is being reviewed                        | -       |
| `--background`     | Accepted and ignored: removing a comment raises no notice | -       |
| `--focus`          | Accepted and ignored: removing a comment raises no notice | -       |
| `--json`           | Output the removed comment as JSON                        | -       |

```bash
maestro-cli diff-review remove <comment-id> --agent <agent-id>
```

## `maestro-cli diff-review clear`

Discard every pending comment

| Option             | Description                                       | Default |
| ------------------ | ------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent whose diff is being reviewed                | -       |
| `--background`     | Accepted and ignored: discarding raises no notice | -       |
| `--focus`          | Accepted and ignored: discarding raises no notice | -       |
| `--json`           | Output as JSON                                    | -       |

```bash
maestro-cli diff-review clear --agent <agent-id>
```

## `maestro-cli diff-review send`

Send every current comment to the agent as one queued prompt

| Option             | Description                                                               | Default |
| ------------------ | ------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent to send the review to                                               | -       |
| `--compose`        | Put the review in the agent's message box instead of sending it           | -       |
| `--tab <tab-id>`   | AI tab that takes the review, by id or unique prefix (default: a new tab) | -       |
| `--background`     | Deliver without switching the view (the default)                          | -       |
| `--focus`          | Take the user to the agent, as the Send Review button does                | -       |
| `--json`           | Output what was sent, what was left behind, and the prompt as JSON        | -       |

```bash
maestro-cli diff-review send --agent <agent-id>
```

## `maestro-cli file-review`

Pin review comments to lines of a file and send them to an agent as one review

## `maestro-cli file-review list <file>`

Show the pending comments on a file, flagging any whose lines changed since

| Option             | Description                                                      | Default |
| ------------------ | ---------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent the review goes to                                         | -       |
| `--background`     | Accepted and ignored: listing comments changes nothing on screen | -       |
| `--focus`          | Accepted and ignored: listing comments changes nothing on screen | -       |
| `--json`           | Output as JSON                                                   | -       |

```bash
maestro-cli file-review list src/app.ts --agent <agent-id> --json
```

## `maestro-cli file-review add <file> <lines> <comment>`

Pin a comment to lines of a file (lines: 12 or 12-14), quoting them from disk

| Option             | Description                                             | Default |
| ------------------ | ------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent the review goes to                                | -       |
| `--background`     | Accepted and ignored: adding a comment raises no notice | -       |
| `--focus`          | Accepted and ignored: adding a comment raises no notice | -       |
| `--json`           | Output the new comment as JSON                          | -       |

```bash
maestro-cli file-review add src/app.ts 12-14 "Handle the empty case" --agent <agent-id>
```

## `maestro-cli file-review edit <file> <comment-id> <comment>`

Reword a pending comment, keeping its id and lines (accepts a unique id prefix)

| Option             | Description                                              | Default |
| ------------------ | -------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent the review goes to                                 | -       |
| `--background`     | Accepted and ignored: editing a comment raises no notice | -       |
| `--focus`          | Accepted and ignored: editing a comment raises no notice | -       |
| `--json`           | Output the updated comment as JSON                       | -       |

```bash
maestro-cli file-review edit src/app.ts <comment-id> "Handle the empty list too" --agent <agent-id>
```

## `maestro-cli file-review remove <file> <comment-id>`

Drop one pending comment (accepts a unique id prefix)

| Option             | Description                                               | Default |
| ------------------ | --------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent the review goes to                                  | -       |
| `--background`     | Accepted and ignored: removing a comment raises no notice | -       |
| `--focus`          | Accepted and ignored: removing a comment raises no notice | -       |
| `--json`           | Output the removed comment as JSON                        | -       |

```bash
maestro-cli file-review remove src/app.ts <comment-id> --agent <agent-id>
```

## `maestro-cli file-review clear <file>`

Discard every pending comment on a file

| Option             | Description                                       | Default |
| ------------------ | ------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent the review goes to                          | -       |
| `--background`     | Accepted and ignored: discarding raises no notice | -       |
| `--focus`          | Accepted and ignored: discarding raises no notice | -       |
| `--json`           | Output as JSON                                    | -       |

```bash
maestro-cli file-review clear src/app.ts --agent <agent-id>
```

## `maestro-cli file-review send <file>`

Send every current comment on a file to the agent as one queued prompt

| Option             | Description                                                               | Default |
| ------------------ | ------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Agent to send the review to                                               | -       |
| `--compose`        | Put the review in the agent's message box instead of sending it           | -       |
| `--tab <tab-id>`   | AI tab that takes the review, by id or unique prefix (default: a new tab) | -       |
| `--background`     | Deliver without switching the view (the default)                          | -       |
| `--focus`          | Take the user to the agent, as the Send Review button does                | -       |
| `--json`           | Output what was sent, what was left behind, and the prompt as JSON        | -       |

```bash
maestro-cli file-review send src/app.ts --agent <agent-id>
```

## `maestro-cli prompt-link`

Create, list, and revoke one-shot maestro://run links (the window: `open prompt-links`)

## `maestro-cli prompt-link create <agent> [prompt]`

Create a link that runs PROMPT in a new tab of AGENT; prints the URL once

| Option                 | Description                                                                 | Default |
| ---------------------- | --------------------------------------------------------------------------- | ------- |
| `--prompt-file <path>` | Read the prompt from a file instead of the argument                         | -       |
| `--uses <n>`           | How many times the link may run: a number, or "unlimited" (default: 1)      | -       |
| `--expires <duration>` | Expire after 12h, 7d, 30d, ... or "never" (default: never)                  | -       |
| `--label <text>`       | A name to recognize the link by in lists and toasts                         | -       |
| `--open <mode>`        | Where the tab opens when the link fires: background (default) or foreground | -       |
| `--background`         | Accepted and ignored: creating a link changes nothing on screen             | -       |
| `--focus`              | Accepted and ignored: creating a link changes nothing on screen             | -       |
| `--json`               | Output the URL and link as JSON                                             | -       |

```bash
maestro-cli prompt-link create <agent-id> "Summarize what changed today"
maestro-cli prompt-link create <agent-id> --prompt-file prompt.md --uses 3 --expires 7d --label "Daily summary"
```

## `maestro-cli prompt-link list`

List active prompt links (never their URLs: only a hash is stored)

| Option         | Description                                             | Default |
| -------------- | ------------------------------------------------------- | ------- |
| `--all`        | Include used, expired, and revoked links                | -       |
| `--background` | Accepted and ignored: listing changes nothing on screen | -       |
| `--focus`      | Accepted and ignored: listing changes nothing on screen | -       |
| `--json`       | Output as JSON                                          | -       |

```bash
maestro-cli prompt-link list
maestro-cli prompt-link list --all --json
```

## `maestro-cli prompt-link revoke <id>`

Revoke a prompt link so it never runs again (accepts a unique id prefix)

| Option         | Description                                              | Default |
| -------------- | -------------------------------------------------------- | ------- |
| `--background` | Accepted and ignored: revoking changes nothing on screen | -       |
| `--focus`      | Accepted and ignored: revoking changes nothing on screen | -       |
| `--json`       | Output the revoked link as JSON                          | -       |

```bash
maestro-cli prompt-link revoke <id>
```

## `maestro-cli search`

Search every agent's messages and tab names and jump to one (the modal: `open search`)

## `maestro-cli search search <query...>`

Search every agent's messages and tab names (open, closed, and History's), newest first; each hit ends with the ids `search open` takes

| Option                        | Description                                                                                                                                                                    | Default |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| `--regex`                     | Treat the query as a regular expression                                                                                                                                        | -       |
| `--case-sensitive`            | Match case exactly                                                                                                                                                             | -       |
| `--semantic`                  | Match transcripts, History and notes by meaning, best first, on the Semantic search assignment                                                                                 | -       |
| `--source <source>`           | Search past work in history, notes (Director's Notes), or transcripts instead; comma list or repeat                                                                            | `[]`    |
| `-a, --agent <id>`            | Only this agent (id, name, or unique prefix; comma list or repeat)                                                                                                             | `[]`    |
| `--filter <dimension=value>`  | Only hits with this facet, as the rail sets it: group, provider, host, speaker (you, agent, thinking, tool, error, other) or tab (open, closed, history); comma list or repeat | `[]`    |
| `--exclude <dimension=value>` | Drop hits with this facet (same dimensions as --filter); comma list or repeat                                                                                                  | `[]`    |
| `--in <scope>`                | What to search: all (default), messages, or tabs (tab names only)                                                                                                              | -       |
| `--since <time>`              | Only hits at or after this time: 30m, 2h, 7d, 1w, an ISO date, or epoch (the time strip)                                                                                       | -       |
| `--until <time>`              | Only hits at or before this time (same forms as --since)                                                                                                                       | -       |
| `-l, --limit <n>`             | Most message hits, and most tab hits, to return (default 50, at most 500; with --semantic or --source, 20 and 100)                                                             | -       |
| `--json`                      | Output as JSON (for scripting)                                                                                                                                                 | -       |

```bash
maestro-cli search "token proxy"
maestro-cli search "ENOENT|EACCES" --regex --filter speaker=error --limit 20
maestro-cli search migration --agent <agent-id> --filter speaker=you --since 1w --json
maestro-cli search "retry backoff" --source history
maestro-cli search "how we handled rate limits" --semantic
```

## `maestro-cli search recent`

List what the Search window shows before you type: recent searches, and the tabs with the newest activity

| Option    | Description                      | Default |
| --------- | -------------------------------- | ------- |
| `--clear` | Forget the recent searches first | -       |
| `--json`  | Output as JSON (for scripting)   | -       |

## `maestro-cli search open <agentId> <tab> [logId]`

Jump the desktop to one message, or (no logId) to one tab: TAB is a tab id, or the session id of a tab only History remembers. A closed tab is reopened, a History tab resumed

| Option           | Description                                              | Default |
| ---------------- | -------------------------------------------------------- | ------- |
| `--query <text>` | Seed the tab's Find bar so every match stays highlighted | -       |
| `--regex`        | The --query is a regular expression                      | -       |
| `--json`         | Output as JSON (for scripting)                           | -       |

```bash
maestro-cli search open <agent-id> <tab-id> <log-id>
maestro-cli search open <agent-id> <tab-id> <log-id> --query "token proxy"
```

## `maestro-cli marketplace`

Browse and import Playbook Exchange playbooks (the modal: `open marketplace`)

## `maestro-cli marketplace list`

List playbooks in the official + local catalog

| Option                  | Description                           | Default |
| ----------------------- | ------------------------------------- | ------- |
| `-c, --category <name>` | Only this category                    | -       |
| `-s, --search <text>`   | Match id, title, description, or tags | -       |
| `--refresh`             | Bypass the catalog cache              | -       |
| `--json`                | Output as JSON (for scripting)        | -       |

```bash
maestro-cli marketplace list --category testing --search "e2e"
```

## `maestro-cli marketplace show <playbook-id>`

Show a playbook's details, documents, and README

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli marketplace show <playbook-id>
```

## `maestro-cli marketplace import <playbook-id>`

Install a playbook into an agent's Auto Run folder

| Option                | Description                                                     | Default |
| --------------------- | --------------------------------------------------------------- | ------- |
| `-a, --agent <id>`    | Target agent ID                                                 | -       |
| `-f, --folder <name>` | Folder name under the Auto Run folder (default: from the title) | -       |
| `--json`              | Output as JSON (for scripting)                                  | -       |

```bash
maestro-cli marketplace import <playbook-id> --agent <agent-id>
```

## `maestro-cli remove-playbook <agent-id> <playbook-id>`

Remove a saved playbook from an agent (find IDs via "list playbooks -a &lt;agent>")

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli remove-playbook <agent-id> <playbook-id>
```

## `maestro-cli cue`

Interact with Maestro Cue automation

## `maestro-cli cue trigger <subscription-name>`

Manually trigger a Cue subscription by name (pipeline siblings with identical trigger settings fire too)

| Option                           | Description                                                                                                       | Default |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------- |
| `-p, --prompt <text>`            | Override the subscription prompt with custom text                                                                 | -       |
| `--json`                         | Output as JSON (for scripting)                                                                                    | -       |
| `--source-agent-id <id>`         | Agent ID to pass as source context for write-back                                                                 | -       |
| `--data-dir <path>`              | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist)                                   | -       |
| `--override <policy-id=value>`   | Explicitly override a Tier 1/2 Cue guardrail (repeatable, e.g. cue.guard.max-concurrent=8)                        | `[]`    |
| `--acknowledge-risk <policy-id>` | Explicitly acknowledge a Tier 2/3 Cue boundary risk (repeatable; --force never satisfies this)                    | `[]`    |
| `--scope <scope>`                | Waiver scope for inline policy overrides: once, duration, subscription, pipeline, project, global (default: once) | -       |
| `--ttl <duration>`               | Waiver duration for --scope duration or Tier 3 subscription (e.g. 15m, 1h, 24h, 7d)                               | -       |
| `--reason <text>`                | Reason recorded in the policy audit trail (required >= 8 chars for Tier 3)                                        | -       |
| `--confirm-phrase <exact>`       | Exact confirmation phrase required for Tier 3 critical rules (printed in violation output)                        | -       |
| `--policy-key-file <path>`       | Explicit 0400/0600 key file for headless Tier 3 policy receipts when OS keyring is unavailable                    | -       |

```bash
maestro-cli cue trigger "Nightly review" --prompt "Focus on the auth module"
```

## `maestro-cli cue list`

List all Cue subscriptions across agents

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--json`            | Output as JSON (for scripting)                                                  | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |

```bash
maestro-cli cue list --json
```

## `maestro-cli cue status`

Show whether the Cue engine is running, stopped, or blocked by a lease, and what it holds for power

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli cue status --json
```

## `maestro-cli cue model <subscription-name>`

Show or set the model tier, exact model, and effort a Cue subscription runs at (no setting flag = show)

| Option                     | Description                                                                     | Default |
| -------------------------- | ------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id-or-name>` | Scope to one agent (required when the name exists on two)                       | -       |
| `--tier <level>`           | Model tier: low, medium, high (mapped per provider)                             | -       |
| `--model <id>`             | Exact model id (instead of --tier)                                              | -       |
| `--effort <level>`         | Effort: low, medium, high (mapped per provider)                                 | -       |
| `--clear-model`            | Remove the tier / model and use the agent's own model                           | -       |
| `--clear-effort`           | Remove the effort and use the agent's own effort                                | -       |
| `--json`                   | Output as JSON (for scripting)                                                  | -       |
| `--data-dir <path>`        | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |

```bash
maestro-cli cue model "Nightly review" --tier high --effort low
maestro-cli cue model "Nightly review" --clear-model
```

## `maestro-cli cue enable <subscription>`

Turn a Cue subscription on (name, or the full id from `cue list --json`)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`  | Disambiguate a name several agents share                                        | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |

```bash
maestro-cli cue enable "Nightly review" --agent <agent-id>
```

## `maestro-cli cue disable <subscription>`

Turn a Cue subscription off without deleting it

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`  | Disambiguate a name several agents share                                        | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |

```bash
maestro-cli cue disable "Nightly review" --agent <agent-id>
```

## `maestro-cli cue gate <subscription>`

Show, set, or remove a subscription's gate (a condition a local model checks before a run starts)

| Option                      | Description                                                             | Default |
| --------------------------- | ----------------------------------------------------------------------- | ------- |
| `--set <condition>`         | Set the gate: a condition the event must meet, in plain language        | -       |
| `--on-unavailable <policy>` | When no model can answer: run (start the run and warn; default) or skip | -       |
| `--clear`                   | Remove the gate                                                         | -       |
| `-a, --agent <id>`          | Disambiguate a name several agents share                                | -       |
| `--json`                    | Output as JSON (for scripting)                                          | -       |

```bash
maestro-cli cue gate "PR opened" --set "The PR touches the auth module" --on-unavailable skip
maestro-cli cue gate "PR opened" --clear
```

## `maestro-cli cue screen <subscription>`

Show or set a subscription's prompt-injection screen (a local classifier scores untrusted text before a run starts)

| Option                | Description                                                                                                                | Default |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--mode <mode>`       | on (always screen), off (never), or auto (screen GitHub and webhook events, and commands that use untrusted text; default) | -       |
| `--threshold <score>` | Block at or above this score, above 0 and at most 1 (default 0.8)                                                          | -       |
| `-a, --agent <id>`    | Disambiguate a name several agents share                                                                                   | -       |
| `--json`              | Output as JSON (for scripting)                                                                                             | -       |

```bash
maestro-cli cue screen "PR opened" --mode on --threshold 0.8
```

## `maestro-cli cue battery [subscription]`

List what waits for power while this computer is on battery, or show or set it for one subscription

| Option             | Description                                                                              | Default |
| ------------------ | ---------------------------------------------------------------------------------------- | ------- |
| `--mode <mode>`    | run (never wait), hold (always wait), or auto (follow the Save battery setting; default) | -       |
| `-a, --agent <id>` | Disambiguate a name several agents share, or list one agent only                         | -       |
| `--json`           | Output as JSON (for scripting)                                                           | -       |

```bash
maestro-cli cue battery
maestro-cli cue battery "Nightly review"
maestro-cli cue battery "Deadline check" --mode run
```

## `maestro-cli cue pipelines`

List Cue pipelines with their owning agent, group, and suspended state

| Option                     | Description                                                                     | Default |
| -------------------------- | ------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id-or-name>` | Only pipelines this agent owns                                                  | -       |
| `-g, --group <id-or-name>` | Only pipelines owned by an agent in this Left Bar group                         | -       |
| `--sort <order>`           | Order by name, or creation (most recently created first)                        | `name`  |
| `--json`                   | Output as JSON (for scripting)                                                  | -       |
| `--data-dir <path>`        | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |

```bash
maestro-cli cue pipelines --group <group-id>
```

## `maestro-cli cue suspend [pipelines...]`

Switch off every subscription of the named pipelines, or of every pipeline an agent or group owns

| Option                     | Description                                                                     | Default |
| -------------------------- | ------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id-or-name>` | Suspend every pipeline this agent owns                                          | -       |
| `-g, --group <id-or-name>` | Suspend every pipeline owned by an agent in this Left Bar group                 | -       |
| `--dry-run`                | Show which pipelines would change without writing anything                      | -       |
| `--json`                   | Output as JSON (for scripting)                                                  | -       |
| `--data-dir <path>`        | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |

```bash
maestro-cli cue suspend "Nightly review" "PR triage"
maestro-cli cue suspend --agent <agent-id> --dry-run
```

## `maestro-cli cue resume [pipelines...]`

Switch every subscription of the named pipelines back on, or of every pipeline an agent or group owns

| Option                     | Description                                                                     | Default |
| -------------------------- | ------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id-or-name>` | Resume every pipeline this agent owns                                           | -       |
| `-g, --group <id-or-name>` | Resume every pipeline owned by an agent in this Left Bar group                  | -       |
| `--dry-run`                | Show which pipelines would change without writing anything                      | -       |
| `--json`                   | Output as JSON (for scripting)                                                  | -       |
| `--data-dir <path>`        | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |

```bash
maestro-cli cue resume --group <group-id>
```

## `maestro-cli cue fleet`

The Cue Dashboard: runs per hour over the last day, the next fires, what triggers what, and what needs attention

| Option          | Description                                                           | Default |
| --------------- | --------------------------------------------------------------------- | ------- |
| `--hour <hour>` | List what ran in one local hour (0-23, or a timestamp)                | -       |
| `--heartbeats`  | Count time.heartbeat runs too (hidden by default, like the Dashboard) | -       |
| `--json`        | Output as JSON (for scripting)                                        | -       |

```bash
maestro-cli cue fleet
maestro-cli cue fleet --hour 14 --heartbeats --json
```

## `maestro-cli cue activity`

Show recent Cue runs, newest first

| Option              | Description                                                                                                                                   | Default |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`  | Only runs for this agent                                                                                                                      | -       |
| `-n, --limit <n>`   | How many runs to show (default 20)                                                                                                            | -       |
| `--json`            | Output as JSON (for scripting)                                                                                                                | -       |
| `--data-dir <path>` | Data directory whose app or host is asked, and whose cue.db is read when neither answers (default: MAESTRO_USER_DATA or the platform default) | -       |

```bash
maestro-cli cue activity --agent <agent-id> --limit 20
```

## `maestro-cli cue schedule`

Create a scheduled task (or --list / --cancel / --reschedule / --pause)

| Option                            | Description                                                                                                                                                                  | Default |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--in <duration>`                 | One-shot: fire after a relative delay (e.g. 30s, 20m, 2h, 1d)                                                                                                                | -       |
| `--at <timestamp>`                | One-shot: fire at ISO-8601 timestamp or "YYYY-MM-DD HH:MM" (local)                                                                                                           | -       |
| `--daily-at <times>`              | Repeating: comma-separated HH:MM times (e.g. 09:00,17:30)                                                                                                                    | -       |
| `--days <days>`                   | Limit --daily-at to these days (e.g. mon,tue,wed,thu,fri)                                                                                                                    | -       |
| `--every <duration>`              | Repeating: fire on an interval (e.g. 30m, 2h, 1d)                                                                                                                            | -       |
| `--list`                          | List scheduled tasks across agents                                                                                                                                           | -       |
| `--kind <kind>`                   | Filter --list by kind: once, daily, interval, all (default: all)                                                                                                             | -       |
| `--cancel <name>`                 | Cancel a scheduled task by name                                                                                                                                              | -       |
| `--reschedule <name>`             | Change when an existing task fires (pass the timing flag too)                                                                                                                | -       |
| `--pause <name>`                  | Disable a task without deleting it                                                                                                                                           | -       |
| `--resume <name>`                 | Re-enable a paused task                                                                                                                                                      | -       |
| `-a, --agent <id-or-name>`        | Target agent (required when creating; scopes other modes)                                                                                                                    | -       |
| `-p, --prompt <text>`             | Prompt to send when the task fires. With --auto-run: extra instructions for the run                                                                                          | -       |
| `--auto-run <documents...>`       | Launch an Auto Run of these .md documents (inside the agent's Auto Run folder) instead of sending a prompt. Kept on a failed launch                                          | -       |
| `--reset-on-completion`           | With --auto-run: uncheck every task when the run finishes                                                                                                                    | -       |
| `--loop`                          | With --auto-run: re-run the documents once every task is checked off                                                                                                         | -       |
| `--max-loops <n>`                 | With --auto-run: loop ceiling (implies --loop)                                                                                                                               | -       |
| `--per-document`                  | With --auto-run: one agent turn per document instead of one per task                                                                                                         | -       |
| `--ignore-model-hints`            | With --auto-run: ignore the documents' MAESTRO:MODEL hints                                                                                                                   | -       |
| `--model-source <target>`         | With --auto-run: where the run's model runs, &lt;source id>:&lt;model> or "provider" (as auto-run --model-source)                                                            | -       |
| `--model-source-context <tokens>` | With --auto-run: context size for the model named by --model-source                                                                                                          | -       |
| `--no-auto-resume`                | With --auto-run: stay paused after an agent error                                                                                                                            | -       |
| `--auto-resume-after <minutes>`   | With --auto-run: minutes between auto-resume attempts                                                                                                                        | -       |
| `--max-auto-resumes <n>`          | With --auto-run: auto-resume attempt ceiling                                                                                                                                 | -       |
| `--worktree-branch <name>`        | With --auto-run: create a worktree on this branch when the run fires, and run there                                                                                          | -       |
| `--worktree-agent <id-or-name>`   | With --auto-run: run in this already-open worktree agent                                                                                                                     | -       |
| `--worktree-path <path>`          | With --auto-run: run in the worktree already on disk at this path                                                                                                            | -       |
| `--base-branch <ref>`             | With a worktree flag: ref a new branch is cut from, and the pull request target                                                                                              | -       |
| `--create-pr`                     | With a worktree flag: open a pull request when the run finishes                                                                                                              | -       |
| `--tab <tab-id>`                  | Deliver the prompt into this existing AI tab of --agent (waits behind a busy turn, marks the tab unread, never moves the view; a closed tab falls back to a new tab + toast) | -       |
| `--here`                          | Like --tab, for the AI tab this command runs from (an agent scheduling its own follow-up); --agent defaults to that agent                                                    | -       |
| `--notify`                        | Show a toast notification when the task fires                                                                                                                                | -       |
| `--sticky`                        | Make the notify toast sticky (requires --notify)                                                                                                                             | -       |
| `-m, --message <text>`            | Body for the notify toast (defaults to label/prompt)                                                                                                                         | -       |
| `-n, --name <name>`               | Custom subscription name (auto-generated when omitted)                                                                                                                       | -       |
| `-l, --label <text>`              | Human-readable label (defaults to truncated prompt)                                                                                                                          | -       |
| `--pipeline <name>`               | Pipeline name (default: Tasks)                                                                                                                                               | -       |
| `--grace-minutes <n>`             | Override the default 360-minute grace window                                                                                                                                 | -       |
| `--tier <level>`                  | Model tier for the prompt run: low, medium, high (mapped per provider)                                                                                                       | -       |
| `--model <id>`                    | Exact model id for the prompt run (instead of --tier). With --auto-run: model for this run only                                                                              | -       |
| `--effort <level>`                | Effort for the prompt run: low, medium, high (mapped per provider). With --auto-run: reasoning effort for this run only                                                      | -       |
| `--keep-on-failure`               | Keep the subscription on a failed/timed-out run (default: self-destructs on both success and failure)                                                                        | -       |
| `--gate <condition>`              | Only run when a local model says the fire meets this condition (edit later with `cue gate`)                                                                                  | -       |
| `--gate-on-unavailable <policy>`  | With --gate, when no model can answer: run (default) or skip                                                                                                                 | -       |
| `--on-battery <mode>`             | Repeating tasks: run on battery, or hold until power returns (default: follow the Save battery setting; edit later with `cue battery`)                                       | -       |
| `--data-dir <path>`               | Maestro data directory to use (overrides MAESTRO_USER_DATA)                                                                                                                  | -       |
| `--json`                          | Output as JSON (for scripting)                                                                                                                                               | -       |
| `--override <policy-id=value>`    | Explicitly override a Tier 1/2 Cue guardrail (repeatable, e.g. cue.guard.max-concurrent=8)                                                                                   | `[]`    |
| `--acknowledge-risk <policy-id>`  | Explicitly acknowledge a Tier 2/3 Cue boundary risk (repeatable; --force never satisfies this)                                                                               | `[]`    |
| `--scope <scope>`                 | Waiver scope for inline policy overrides: once, duration, subscription, pipeline, project, global (default: once)                                                            | -       |
| `--ttl <duration>`                | Waiver duration for --scope duration or Tier 3 subscription (e.g. 15m, 1h, 24h, 7d)                                                                                          | -       |
| `--reason <text>`                 | Reason recorded in the policy audit trail (required >= 8 chars for Tier 3)                                                                                                   | -       |
| `--confirm-phrase <exact>`        | Exact confirmation phrase required for Tier 3 critical rules (printed in violation output)                                                                                   | -       |
| `--policy-key-file <path>`        | Explicit 0400/0600 key file for headless Tier 3 policy receipts when OS keyring is unavailable                                                                               | -       |

```bash
maestro-cli cue schedule --in 20m --agent <agent-id> --prompt "Check the deploy status"
maestro-cli cue schedule --daily-at 09:00 --days mon,tue,wed,thu,fri --agent <agent-id> --prompt "Draft the standup"
maestro-cli cue schedule --list --kind daily
```

## `maestro-cli cue pipeline`

Manage Cue pipeline layout entries (cue-pipeline-layout.json)

## `maestro-cli cue pipeline list`

List all pipelines in the layout file

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli cue pipeline list --json
```

## `maestro-cli cue pipeline get <name>`

Print one pipeline entry as JSON to stdout

| Option   | Description                                    | Default |
| -------- | ---------------------------------------------- | ------- |
| `--json` | Output as JSON (default; flag kept for parity) | -       |

```bash
maestro-cli cue pipeline get "Nightly review" --json
```

## `maestro-cli cue pipeline export <name>`

Alias for `get`: print one pipeline entry as JSON to stdout

| Option   | Description                                    | Default |
| -------- | ---------------------------------------------- | ------- |
| `--json` | Output as JSON (default; flag kept for parity) | -       |

```bash
maestro-cli cue pipeline export "Nightly review" > pipeline.json
```

## `maestro-cli cue pipeline add <name>`

Add a new pipeline entry from a JSON file

| Option          | Description                                              | Default |
| --------------- | -------------------------------------------------------- | ------- |
| `--from <file>` | JSON file with one pipeline entry (matches `get` output) | -       |
| `--force`       | Replace any existing pipeline with the same name/id      | -       |
| `--json`        | Output as JSON (for scripting)                           | -       |

```bash
maestro-cli cue pipeline add "Nightly review" --from pipeline.json
```

## `maestro-cli cue pipeline replace <name>`

Replace an existing pipeline entry from a JSON file

| Option          | Description                                              | Default |
| --------------- | -------------------------------------------------------- | ------- |
| `--from <file>` | JSON file with one pipeline entry (matches `get` output) | -       |
| `--json`        | Output as JSON (for scripting)                           | -       |

```bash
maestro-cli cue pipeline replace "Nightly review" --from pipeline.json
```

## `maestro-cli cue pipeline remove <name>`

Remove a pipeline entry by name or id

| Option    | Description                                                  | Default |
| --------- | ------------------------------------------------------------ | ------- |
| `--force` | Suppress the no-op error when the pipeline is already absent | -       |
| `--json`  | Output as JSON (for scripting)                               | -       |

```bash
maestro-cli cue pipeline remove "Nightly review" --force
```

## `maestro-cli cue pipeline rename <old-name> <new-name>`

Rename a Cue pipeline across every participating .maestro/cue.yaml and layout file

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue pipeline rename "Nightly review" "Weekly review" --json
```

## `maestro-cli cue engine`

Run Maestro Cue unattended (no desktop app) and control that runner

## `maestro-cli cue engine start`

Start the Cue engine in this process and block until Ctrl+C / stopped. Agents inherit the whole environment unless MAESTRO_SERVER_MODE=1 (set by the server unit and image), which passes only the server allowlist plus MAESTRO_SERVER_ENV_ALLOW and declared secrets

| Option                           | Description                                                                                                       | Default  |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------- |
| `--json`                         | Print machine-readable start/failure status                                                                       | -        |
| `--data-dir <path>`              | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist)                                   | -        |
| `--log-format <format>`          | Log line format: text, or one JSON object per line on stderr                                                      | `"text"` |
| `--require-ready`                | Refuse to start (exit 1, nothing armed) when the readiness check finds any gap; see "cue engine check"            | -        |
| `--status-port <port>`           | Serve /healthz, /readyz and /status on 127.0.0.1 at this port (documented port: 7433). Off unless given           | -        |
| `--drain-timeout <seconds>`      | On SIGTERM/SIGINT, let runs in flight finish for this long before stopping them; a second signal stops at once    | `90`     |
| `--notify-webhook <url>`         | POST a JSON notice for every notify action and every expired agent login to this http(s) URL                      | -        |
| `--override <policy-id=value>`   | Explicitly override a Tier 1/2 Cue guardrail (repeatable, e.g. cue.guard.max-concurrent=8)                        | `[]`     |
| `--acknowledge-risk <policy-id>` | Explicitly acknowledge a Tier 2/3 Cue boundary risk (repeatable; --force never satisfies this)                    | `[]`     |
| `--scope <scope>`                | Waiver scope for inline policy overrides: once, duration, subscription, pipeline, project, global (default: once) | -        |
| `--ttl <duration>`               | Waiver duration for --scope duration or Tier 3 subscription (e.g. 15m, 1h, 24h, 7d)                               | -        |
| `--reason <text>`                | Reason recorded in the policy audit trail (required >= 8 chars for Tier 3)                                        | -        |
| `--confirm-phrase <exact>`       | Exact confirmation phrase required for Tier 3 critical rules (printed in violation output)                        | -        |
| `--policy-key-file <path>`       | Explicit 0400/0600 key file for headless Tier 3 policy receipts when OS keyring is unavailable                    | -        |

```bash
maestro-cli cue engine start
```

## `maestro-cli cue engine check`

Check that every agent, secret, workspace, cue.yaml and tool the engine needs is present, and that there is something to run; list every gap (exit 1 when not ready)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--json`            | Output as JSON (for scripting)                                                  | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |

```bash
maestro-cli cue engine check --json
```

## `maestro-cli cue engine stop`

Stop a running standalone engine (refuses to signal a desktop-owned one)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--json`            | Output as JSON (for scripting)                                                  | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--wait-ms <ms>`    | How long to wait for the lock to clear after signaling                          | -       |

```bash
maestro-cli cue engine stop --wait-ms 5000
```

## `maestro-cli cue engine status`

Report whether an engine is running and its last known heartbeat

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--json`            | Output as JSON (for scripting)                                                  | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |

```bash
maestro-cli cue engine status --json
```

## `maestro-cli cue engine inspect`

List every agent with a readable .maestro/cue.yaml and its subscription counts

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--json`            | Output as JSON (for scripting)                                                  | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |

```bash
maestro-cli cue engine inspect --json
```

## `maestro-cli cue engine enable`

Start the Cue engine inside the running Maestro desktop app

| Option              | Description                                                               | Default |
| ------------------- | ------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory whose desktop app is targeted (must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                            | -       |

```bash
maestro-cli cue engine enable --json
```

## `maestro-cli cue engine disable`

Stop the Cue engine inside the running Maestro desktop app

| Option              | Description                                                               | Default |
| ------------------- | ------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory whose desktop app is targeted (must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                            | -       |

```bash
maestro-cli cue engine disable --json
```

## `maestro-cli cue policy`

Inspect and manage Maestro Cue boundary rules, presets, waivers, escalations, and audit receipts

## `maestro-cli cue policy list`

List canonical Cue boundary policy rules (optionally filtered by tier)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--tier <tier>`     | Filter by policy tier: 0, 1, 2, or 3                                            | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue policy list --tier 1 --json
```

## `maestro-cli cue policy preset [action] [preset]`

Get or set the host Cue boundary preset (get | set &lt;strict|balanced|power-user|custom>)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue policy preset set balanced --json
```

## `maestro-cli cue policy waivers`

List active (or all) Cue policy waivers

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--active`          | Show active waivers only (default)                                              | -       |
| `--all`             | Include expired, consumed, and revoked waivers                                  | -       |
| `--policy <id>`     | Filter by policy ID                                                             | -       |
| `--project <path>`  | Filter by project root path                                                     | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue policy waivers --active --json
```

## `maestro-cli cue policy waive <policy-id>`

Grant a scoped waiver for an overridable Tier 1/2/3 Cue policy rule

| Option                     | Description                                                                                    | Default |
| -------------------------- | ---------------------------------------------------------------------------------------------- | ------- |
| `--scope <scope>`          | Waiver scope: once, duration, subscription, pipeline, project, or global                       | -       |
| `--ttl <duration>`         | Duration for --scope duration or Tier 3 subscription (e.g. 15m, 1h, 24h, 7d)                   | -       |
| `--subscription <name>`    | Bind waiver to a specific subscription name                                                    | -       |
| `--pipeline <name>`        | Bind waiver to a specific pipeline name                                                        | -       |
| `--project <path>`         | Bind waiver to a project root path                                                             | -       |
| `--override-value <json>`  | Optional numeric or JSON override value for guardrail rules                                    | -       |
| `--reason <text>`          | Reason recorded in the audit receipt (required >= 8 chars for Tier 3)                          | -       |
| `--confirm-phrase <exact>` | Exact typed confirmation phrase required for Tier 3 rules                                      | -       |
| `--policy-key-file <path>` | Explicit 0400/0600 key file for headless Tier 3 policy receipts when OS keyring is unavailable | -       |
| `--data-dir <path>`        | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist)                | -       |
| `--json`                   | Output as JSON (for scripting)                                                                 | -       |

```bash
maestro-cli cue policy waive CUE-T1-001 --scope subscription --subscription "PR review" --reason "Approved for repo"
```

## `maestro-cli cue policy revoke [waiver-id]`

Revoke one Cue policy waiver by ID or all active waivers with --all

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--all`             | Revoke all active waivers (optionally scoped by --project or --tier)            | -       |
| `--project <path>`  | With --all: only revoke waivers scoped to this project root                     | -       |
| `--tier <tier>`     | With --all: only revoke waivers of tier 1, 2, or 3                              | -       |
| `--reason <text>`   | Reason recorded in the audit receipt                                            | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue policy revoke <waiver-id> --reason "No longer needed"
```

## `maestro-cli cue policy escalations`

List pending runtime Cue policy escalations awaiting resolution

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue policy escalations --json
```

## `maestro-cli cue policy resolve <escalation-id>`

Approve or abort a parked Cue policy escalation using its single-use correlation token

| Option                     | Description                                                                                    | Default |
| -------------------------- | ---------------------------------------------------------------------------------------------- | ------- |
| `--approve`                | Approve the escalation and resume the parked run                                               | -       |
| `--abort`                  | Abort the escalation without running                                                           | -       |
| `--token <tok>`            | Single-use correlation token from `cue policy escalations`                                     | -       |
| `--scope <scope>`          | Waiver scope when approving (default: once)                                                    | -       |
| `--ttl <duration>`         | Waiver duration when approving with --scope duration (e.g. 15m, 1h, 24h, 7d)                   | -       |
| `--override-value <json>`  | Optional JSON override value when approving                                                    | -       |
| `--reason <text>`          | Reason recorded in the audit receipt (required >= 8 chars for Tier 3)                          | -       |
| `--confirm-phrase <exact>` | Exact typed confirmation phrase required for Tier 3 approvals                                  | -       |
| `--policy-key-file <path>` | Explicit 0400/0600 key file for headless Tier 3 policy receipts when OS keyring is unavailable | -       |
| `--data-dir <path>`        | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist)                | -       |
| `--json`                   | Output as JSON (for scripting)                                                                 | -       |

```bash
maestro-cli cue policy resolve <escalation-id> --approve --token <token>
```

## `maestro-cli cue policy audit`

Query the hash-chained Cue policy audit trail

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `-n, --limit <n>`   | Maximum audit events to return (default: 50)                                    | -       |
| `--policy <id>`     | Filter by policy ID                                                             | -       |
| `--kind <kind>`     | Filter by audit event kind                                                      | -       |
| `--since <iso>`     | Only events at or after this ISO-8601 timestamp or epoch ms                     | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue policy audit --limit 20 --json
```

## `maestro-cli cue quarantine`

The events a prompt-injection screen stopped (Safety > Needs a Decision): list, allow once, dismiss

## `maestro-cli cue quarantine list`

List the events the local screen or SusFactor blocked, or held because it could not score them

| Option                  | Description                                                                     | Default |
| ----------------------- | ------------------------------------------------------------------------------- | ------- |
| `--session <id>`        | Filter by session/agent ID                                                      | -       |
| `--subscription <name>` | Filter by subscription name                                                     | -       |
| `--all`                 | Include events already allowed or dismissed                                     | -       |
| `-n, --limit <n>`       | Maximum events to return                                                        | -       |
| `--data-dir <path>`     | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`                | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue quarantine list --subscription "PR review" --json
```

## `maestro-cli cue quarantine allow <subscription-id> <content-hash>`

Allow one quarantined event to run once, pinned to its content hash (writes a Tier 2 policy receipt)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--reason <text>`   | Optional reason recorded in the policy receipt                                  | -       |
| `--dispatch`        | Run the event now instead of when it next arrives (requires the desktop app)    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue quarantine allow <subscription-id> <content-hash> --dispatch --reason "Read it, safe"
```

## `maestro-cli cue quarantine dismiss <subscription-id> <content-hash>`

Dismiss a quarantined event without running it

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--reason <text>`   | Optional reason recorded in the audit trail                                     | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue quarantine dismiss <subscription-id> <content-hash> --reason "An injection"
```

## `maestro-cli cue quarantine status`

Which screen outside events (GitHub, webhook) go through now (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli cue quarantine status --json
```

## `maestro-cli cue settings`

Read and update global Maestro Cue settings across participating cue.yaml files

## `maestro-cli cue settings get`

Show merged global Cue settings

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue settings get --json
```

## `maestro-cli cue settings set`

Update global Cue settings (policy-gated via CuePolicyService)

| Option                                   | Description                                                                                                                                                                                                                  | Default |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--timeout-minutes <n>`                  | Run timeout in minutes                                                                                                                                                                                                       | -       |
| `--timeout-on-fail <mode>`               | Fan-in timeout behavior: break or continue                                                                                                                                                                                   | -       |
| `--max-concurrent <n>`                   | Max concurrent runs per session                                                                                                                                                                                              | -       |
| `--queue-size <n>`                       | Per-session queue capacity (0 = no buffering)                                                                                                                                                                                | -       |
| `--max-global-concurrent <n>`            | Max concurrent Cue runs across all agents                                                                                                                                                                                    | -       |
| `--max-chain-depth <n>`                  | Max chain propagation hops from root trigger                                                                                                                                                                                 | -       |
| `--max-chain-runs <n>`                   | Max total runs spawned per chain root                                                                                                                                                                                        | -       |
| `--max-runs-per-hour <n>`                | Sliding-window runs per hour cap per subscription                                                                                                                                                                            | -       |
| `--circuit-breaker-failures <n>`         | Consecutive failures before tripping circuit breaker                                                                                                                                                                         | -       |
| `--circuit-breaker-cooldown-minutes <n>` | Cooldown in minutes after circuit breaker trips                                                                                                                                                                              | -       |
| `--max-cost-usd-per-day <usd>`           | Rolling 24h USD spend cap across Cue runs                                                                                                                                                                                    | -       |
| `--max-tokens-per-day <n>`               | Rolling 24h token cap fallback when USD is omitted                                                                                                                                                                           | -       |
| `--susfactor-enabled <bool>`             | Enable or disable 0DIN SusFactor scanning (true\|false)                                                                                                                                                                      | -       |
| `--susfactor-threshold <n>`              | SusFactor block threshold (0..1)                                                                                                                                                                                             | -       |
| `--susfactor-fail-mode <mode>`           | SusFactor fail mode: open, closed, or escalate                                                                                                                                                                               | -       |
| `--susfactor-max-chars <n>`              | Max characters scored and injected for external bodies                                                                                                                                                                       | -       |
| `--save-battery <boolean>`               | On battery, heartbeat, scheduled and GitHub agent work, and agent work another Cue run triggers, waits until power returns. Agents on another computer keep running. Saved for this computer, not in cue.yaml; pass it alone | -       |
| `--injection-second-opinion <boolean>`   | Ask System One about a text the local prompt-injection screen flagged before the run is stopped. A cloud engine is sent only text of a public GitHub repository. Saved for this computer, not in cue.yaml                    | -       |
| `--data-dir <path>`                      | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist)                                                                                                                                              | -       |
| `--json`                                 | Output as JSON (for scripting)                                                                                                                                                                                               | -       |
| `--override <policy-id=value>`           | Explicitly override a Tier 1/2 Cue guardrail (repeatable, e.g. cue.guard.max-concurrent=8)                                                                                                                                   | `[]`    |
| `--acknowledge-risk <policy-id>`         | Explicitly acknowledge a Tier 2/3 Cue boundary risk (repeatable; --force never satisfies this)                                                                                                                               | `[]`    |
| `--scope <scope>`                        | Waiver scope for inline policy overrides: once, duration, subscription, pipeline, project, global (default: once)                                                                                                            | -       |
| `--ttl <duration>`                       | Waiver duration for --scope duration or Tier 3 subscription (e.g. 15m, 1h, 24h, 7d)                                                                                                                                          | -       |
| `--reason <text>`                        | Reason recorded in the policy audit trail (required >= 8 chars for Tier 3)                                                                                                                                                   | -       |
| `--confirm-phrase <exact>`               | Exact confirmation phrase required for Tier 3 critical rules (printed in violation output)                                                                                                                                   | -       |
| `--policy-key-file <path>`               | Explicit 0400/0600 key file for headless Tier 3 policy receipts when OS keyring is unavailable                                                                                                                               | -       |

```bash
maestro-cli cue settings set --max-concurrent 2 --timeout-minutes 15
maestro-cli cue settings set --save-battery true
maestro-cli cue settings set --injection-second-opinion true
```

## `maestro-cli cue run`

List, show, and stop active Cue runs in the running Maestro desktop engine

## `maestro-cli cue run list`

List currently active Cue runs

| Option              | Description                                                               | Default |
| ------------------- | ------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory whose desktop app is targeted (must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                            | -       |

```bash
maestro-cli cue run list --json
```

## `maestro-cli cue run show <run-id>`

Show what an active Cue run has said and done so far

| Option              | Description                                                               | Default |
| ------------------- | ------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory whose desktop app is targeted (must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                            | -       |

```bash
maestro-cli cue run show <run-id> --json
```

## `maestro-cli cue run stop <run-id>`

Stop a specific active Cue run by ID

| Option              | Description                                                               | Default |
| ------------------- | ------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory whose desktop app is targeted (must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                            | -       |

```bash
maestro-cli cue run stop <run-id> --json
```

## `maestro-cli cue run stop-all`

Stop all currently active Cue runs

| Option              | Description                                                               | Default |
| ------------------- | ------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory whose desktop app is targeted (must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                            | -       |

```bash
maestro-cli cue run stop-all --json
```

## `maestro-cli cue backup`

Create, list, inspect, diff, restore, and delete Cue configuration backups

## `maestro-cli cue backup create`

Create a new zip backup of every workspace .maestro/cue.yaml and prompts

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue backup create --json
```

## `maestro-cli cue backup list`

List Cue backups in the data directory, newest first

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue backup list --json
```

## `maestro-cli cue backup inspect <id>`

Inspect a backup manifest (accepts filename, unique prefix, or path)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue backup inspect <backup-id> --json
```

## `maestro-cli cue backup diff <id>`

Compare every file in a backup against its live counterpart on disk

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue backup diff <backup-id> --json
```

## `maestro-cli cue backup restore <id>`

Restore a single file (--file &lt;rel>) or all files (--all) from a backup

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--file <rel>`      | Relative path inside .maestro/ to restore (e.g. cue.yaml)                       | -       |
| `--workspace <id>`  | Workspace ID when --file appears in multiple workspaces                         | -       |
| `--all`             | Restore every file in the backup (default when --file is omitted)               | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue backup restore <backup-id> --file cue.yaml
```

## `maestro-cli cue backup delete <id>`

Delete a backup zip from the cue-backups directory

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue backup delete <backup-id> --json
```

## `maestro-cli cue config`

Show and validate .maestro/cue.yaml files against schema and boundary policies

## `maestro-cli cue config show [agent-or-path]`

Print the raw .maestro/cue.yaml for an agent or project directory

| Option                     | Description                                                                     | Default |
| -------------------------- | ------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id-or-name>` | Agent ID or name whose cue.yaml to display                                      | -       |
| `--data-dir <path>`        | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`                   | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue config show --agent <agent-id>
```

## `maestro-cli cue config validate [path-or-agent]`

Validate a .maestro/cue.yaml file against Cue schema and boundary policies

| Option                     | Description                                                                     | Default |
| -------------------------- | ------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id-or-name>` | Agent ID or name whose cue.yaml to validate                                     | -       |
| `--data-dir <path>`        | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`                   | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli cue config validate --agent <agent-id> --json
```

## `maestro-cli bundle`

Export, validate, inspect, and import portable Cue pipeline and agent bundles

## `maestro-cli bundle export`

Export one Cue pipeline or one agent to a deterministic bundle zip. Refuses, writing nothing, when an exported cue.yaml would fail bundle validate

| Option                     | Description                                                                                                                                                                               | Default |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id-or-name>` | Export this agent (exclusive with --pipeline)                                                                                                                                             | -       |
| `-p, --pipeline <name>`    | Export this Cue pipeline (exclusive with --agent)                                                                                                                                         | -       |
| `-o, --output <path>`      | Zip to write (default: ./&lt;name>.maestro-bundle.zip)                                                                                                                                    | -       |
| `--allow-inline-secrets`   | Export subscriptions that hold a literal webhook.secret                                                                                                                                   | -       |
| `--data-dir <path>`        | Read Maestro's data from this directory instead of the default                                                                                                                            | -       |
| `--created-at <iso>`       | Record this ISO-8601 time as the bundle creation time                                                                                                                                     | -       |
| `--no-claude-skills`       | Leave out Claude Code skills (.claude/skills)                                                                                                                                             | -       |
| `--no-claude-mcp`          | Leave out .mcp.json (exported with secrets as $\{VAR\} references)                                                                                                                        | -       |
| `--no-claude-memory`       | Leave out CLAUDE.md and Claude auto memory (exported with secret-looking tokens redacted)                                                                                                 | -       |
| `--no-cue`                 | Leave out the agent's Cue subscriptions (--agent only)                                                                                                                                    | -       |
| `--exact`                  | Exact copy: also carry secret values, binary paths, SSH and other providers settings, and local folders, so an import on this machine restores the agent as it was. Do not share the file | -       |
| `--json`                   | Output as JSON (for scripting)                                                                                                                                                            | -       |

```bash
maestro-cli bundle export --agent <agent-id> --output agent.maestro-bundle.zip
maestro-cli bundle export --agent <agent-id> --exact --output exact-agent.maestro-bundle.zip
```

## `maestro-cli bundle validate <bundle>`

Check a bundle zip: file hashes both ways, cue.yaml, references, secrets, and engine version

| Option        | Description                                                                                                                                                        | Default |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| `--check-env` | Also check that this machine supplies each required secret (systemd credential, /run/secrets file, or environment variable); missing or unusable ones are warnings | -       |
| `--json`      | Output as JSON (for scripting)                                                                                                                                     | -       |

```bash
maestro-cli bundle validate agent.maestro-bundle.zip
```

## `maestro-cli bundle inspect <bundle>`

Describe a bundle from its manifest and README without unpacking the rest

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli bundle inspect agent.maestro-bundle.zip --json
```

## `maestro-cli bundle import <bundle>`

Import a bundle into the running app, or with it closed into a data directory, plus local workspace folders. Prints the plan, shell commands included, before the first write

| Option                           | Description                                                                                                       | Default |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------- |
| `-w, --workspace <key=path>`     | Map a bundle workspace to its own local folder (repeatable, one per workspace)                                    | `[]`    |
| `--agent-path <tool=path>`       | Set the binary a provider runs, e.g. claude-code=/usr/local/bin/claude (repeatable)                               | `[]`    |
| `--data-dir <path>`              | Import into this Maestro data directory instead of the default                                                    | -       |
| `--dry-run`                      | Report everything the import would do, including conflicts; write nothing                                         | -       |
| `--force`                        | Overwrite conflicting agents, subscriptions, playbooks, files, and paths                                          | -       |
| `-g, --group <id>`               | Put the agents the import creates in this Left Bar group                                                          | -       |
| `--use-local`                    | Apply an exact copy's machine data (secret values, binary paths, SSH, folders; off by default)                    | -       |
| `--no-local`                     | Ignore an exact copy's machine data (secret values, binary paths, SSH, folders; default)                          | -       |
| `--allow-shell`                  | Allow importing subscriptions that run shell commands (refused by default)                                        | -       |
| `--reject-shell-commands`        | Refuse the import, before anything is written, if any subscription runs a shell command (default)                 | -       |
| `--allow-mcp`                    | Allow importing or merging .mcp.json MCP server definitions (refused by default)                                  | -       |
| `--allow-executables`            | Allow importing skill scripts with executable (0755) permissions (refused by default)                             | -       |
| `--start-active`                 | Keep imported Cue triggers enabled instead of pausing them on import (paused by default)                          | -       |
| `--json`                         | Output as JSON (for scripting): one document, after the import                                                    | -       |
| `--override <policy-id=value>`   | Explicitly override a Tier 1/2 Cue guardrail (repeatable, e.g. cue.guard.max-concurrent=8)                        | `[]`    |
| `--acknowledge-risk <policy-id>` | Explicitly acknowledge a Tier 2/3 Cue boundary risk (repeatable; --force never satisfies this)                    | `[]`    |
| `--scope <scope>`                | Waiver scope for inline policy overrides: once, duration, subscription, pipeline, project, global (default: once) | -       |
| `--ttl <duration>`               | Waiver duration for --scope duration or Tier 3 subscription (e.g. 15m, 1h, 24h, 7d)                               | -       |
| `--reason <text>`                | Reason recorded in the policy audit trail (required >= 8 chars for Tier 3)                                        | -       |
| `--confirm-phrase <exact>`       | Exact confirmation phrase required for Tier 3 critical rules (printed in violation output)                        | -       |
| `--policy-key-file <path>`       | Explicit 0400/0600 key file for headless Tier 3 policy receipts when OS keyring is unavailable                    | -       |

```bash
maestro-cli bundle import agent.maestro-bundle.zip --dry-run
```

## `maestro-cli director-notes`

Director's Notes: unified history and AI synopsis

## `maestro-cli director-notes history`

Show unified history across all agents

| Option                   | Description                                                                               | Default |
| ------------------------ | ----------------------------------------------------------------------------------------- | ------- |
| `-d, --days <n>`         | Lookback period in days (default: from app settings)                                      | -       |
| `-f, --format <type>`    | Output format: json, markdown, text (default: text)                                       | -       |
| `--filter <type>`        | Filter by entry type: auto, user, cue, agent                                              | -       |
| `-l, --limit <n>`        | Maximum entries to show (default: 100)                                                    | -       |
| `-s, --search <text>`    | Only entries whose summary, response, tab name, agent name, or sender match &lt;text>     | -       |
| `-g, --group <group...>` | Only agents in these Left Bar groups (name or id, or "ungrouped"); includes nested groups | -       |
| `--json`                 | Output as JSON (shorthand for --format json)                                              | -       |

```bash
maestro-cli director-notes history --days 7 --filter agent --limit 50
```

## `maestro-cli director-notes synopsis`

Generate AI synopsis of recent activity (requires running Maestro app)

| Option                | Description                                          | Default |
| --------------------- | ---------------------------------------------------- | ------- |
| `-d, --days <n>`      | Lookback period in days (default: from app settings) | -       |
| `-f, --format <type>` | Output format: json, markdown, text (default: text)  | -       |
| `--json`              | Output as JSON (shorthand for --format json)         | -       |

```bash
maestro-cli director-notes synopsis --days 7 --format markdown
```

## `maestro-cli status`

Check if the Maestro desktop app is running and reachable, and how long it has been up

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli status --json
```

## `maestro-cli version`

Show the running Maestro app's version, build commit hash, and uptime

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli version --json
```

## `maestro-cli doctor`

Diagnose CLI connectivity, version skew, and configuration

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli doctor --json
```

## `maestro-cli host`

Run the Maestro runtime detached, with no desktop app, and control it

## `maestro-cli host start`

Start a detached host that serves this data directory over the bridge

| Option                   | Description                                                                                        | Default |
| ------------------------ | -------------------------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>`      | Maestro data directory (default: resolved like the desktop app)                                    | -       |
| `--dev`                  | Use the development data directory                                                                 | -       |
| `--port <port>`          | Port to listen on (default: any free port)                                                         | -       |
| `--foreground`           | Serve in this process instead of detaching (what the detached child runs)                          | -       |
| `--stop-grace <seconds>` | On SIGTERM/SIGINT, wait this long for work in flight before stopping (default 30; 0 stops at once) | -       |
| `--no-prevent-sleep`     | macOS: let the Mac sleep even while work is in flight (default: caffeinate holds it awake)         | -       |
| `--json`                 | Output as JSON (for scripting)                                                                     | -       |

```bash
maestro-cli host start --dev
```

## `maestro-cli host status`

Report the host: pid, uptime, lock holder, Cue state, and work in flight

| Option              | Description                                                     | Default |
| ------------------- | --------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory (default: resolved like the desktop app) | -       |
| `--dev`             | Use the development data directory                              | -       |
| `--json`            | Output as JSON (for scripting)                                  | -       |

```bash
maestro-cli host status --dev --json
```

## `maestro-cli host auto-drive`

Show or set (on | off) whether this host answers the finished turns of agents with Auto Drive on; off by default

**Usage:** `maestro-cli host auto-drive [options] [state]`

| Option              | Description                                                     | Default |
| ------------------- | --------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory (default: resolved like the desktop app) | -       |
| `--dev`             | Use the development data directory                              | -       |
| `--json`            | Output as JSON (for scripting)                                  | -       |

```bash
maestro-cli host auto-drive
maestro-cli host auto-drive on
```

## `maestro-cli host pianola`

Turn headless host Pianola on or off, or report its state (on | off | status)

**Usage:** `maestro-cli host pianola [options] [state]`

| Option              | Description                                                     | Default |
| ------------------- | --------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory (default: resolved like the desktop app) | -       |
| `--dev`             | Use the development data directory                              | -       |
| `--json`            | Output as JSON (for scripting)                                  | -       |

```bash
maestro-cli host pianola status
maestro-cli host pianola on
```

## `maestro-cli host endpoint`

Print this data directory's host endpoint (port, token, CLI secret) for Federation over SSH

| Option              | Description                                                     | Default |
| ------------------- | --------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory (default: resolved like the desktop app) | -       |
| `--dev`             | Use the development data directory                              | -       |
| `--json`            | Output as JSON, with the token and the CLI secret               | -       |

```bash
maestro-cli host endpoint --json
```

## `maestro-cli host stop`

Stop the host (refuses while a turn, Auto Run or Cue run is in flight, unless --wait or --force)

| Option              | Description                                                               | Default |
| ------------------- | ------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory (default: resolved like the desktop app)           | -       |
| `--dev`             | Use the development data directory                                        | -       |
| `--wait [seconds]`  | Wait for work in flight to finish (default 300s), then stop; never forces | -       |
| `--force`           | Stop even with work in flight; a run records how it ended first           | -       |
| `--json`            | Output as JSON (for scripting)                                            | -       |

```bash
maestro-cli host stop --dev --wait
```

## `maestro-cli remote-host`

Install, check, start, stop, and remove the maestro-cli host on an SSH remote (Federation)

## `maestro-cli remote-host status <ssh-remote>`

Report whether Maestro is installed on the remote, whether its host runs, and the version skew

| Option                | Description                                                  | Default |
| --------------------- | ------------------------------------------------------------ | ------- |
| `--timeout <seconds>` | Give up on the SSH call after this many seconds (default 60) | -       |
| `--json`              | Output as JSON (for scripting)                               | -       |

```bash
maestro-cli remote-host status <ssh-remote> --json
```

## `maestro-cli remote-host install <ssh-remote>`

Copy this maestro-cli to the remote (with Node.js and SQLite for the remote's platform), or upgrade an older one

| Option                | Description                                                                                 | Default |
| --------------------- | ------------------------------------------------------------------------------------------- | ------- |
| `--start`             | Start the host on the remote once the CLI is in place                                       | -       |
| `--force`             | Install even over a maestro-cli that Maestro did not install there                          | -       |
| `--restart`           | Replace a running host on an older version: stop it, upgrade, start it                      | -       |
| `--no-service`        | Do not register the host with the remote service manager (systemd user unit, launchd agent) | -       |
| `--timeout <seconds>` | Give up on the install after this many seconds (default 600)                                | -       |
| `--json`              | Output as JSON (for scripting)                                                              | -       |

```bash
maestro-cli remote-host install <ssh-remote> --start --json
```

## `maestro-cli remote-host start <ssh-remote>`

Start the host on the remote (as the SSH user) when none runs, then report status

| Option                | Description                                                   | Default |
| --------------------- | ------------------------------------------------------------- | ------- |
| `--timeout <seconds>` | Give up on each SSH call after this many seconds (default 60) | -       |
| `--json`              | Output as JSON (for scripting)                                | -       |

```bash
maestro-cli remote-host start <ssh-remote> --timeout 120
```

## `maestro-cli remote-host stop <ssh-remote>`

Stop the host on the remote and disable its boot service, so it does not come back after a reboot; the install and its data stay

| Option                | Description                                                               | Default |
| --------------------- | ------------------------------------------------------------------------- | ------- |
| `--force`             | Stop even though agents live on the host (their data stays on the remote) | -       |
| `--timeout <seconds>` | Give up on each SSH call after this many seconds (default 60)             | -       |
| `--json`              | Output as JSON (for scripting)                                            | -       |

```bash
maestro-cli remote-host stop <ssh-remote>
maestro-cli remote-host stop <ssh-remote> --force --json
```

## `maestro-cli remote-host uninstall <ssh-remote>`

Stop the host, then remove its boot service and Maestro's own install under ~/.maestro; a maestro-cli Maestro did not install is left alone

| Option                | Description                                                                  | Default |
| --------------------- | ---------------------------------------------------------------------------- | ------- |
| `--force`             | Remove even though agents live on the host (their data stays on the remote)  | -       |
| `--purge-data`        | Also remove the host's data directory; refused while the host holds an agent | -       |
| `--timeout <seconds>` | Give up on each SSH call after this many seconds (default 60)                | -       |
| `--json`              | Output as JSON (for scripting)                                               | -       |

```bash
maestro-cli remote-host uninstall <ssh-remote> --json
```

## `maestro-cli lift <agent>`

Move an SSH remote agent, with its tabs, transcripts, provider sessions and queue, onto the host on its remote

| Option       | Description                                            | Default |
| ------------ | ------------------------------------------------------ | ------- |
| `--dry-run`  | Print what would move and what stays, then stop        | -       |
| `--with-env` | Send secret env vars too (non-secret ones always move) | -       |
| `--json`     | Output as JSON (for scripting)                         | -       |

```bash
maestro-cli lift <agent-id> --dry-run
```

## `maestro-cli unlift [agent]`

Move a hosted agent back from its host: an SSH agent again, with the host's tabs and transcripts; automatic moves then leave it alone

| Option             | Description                                                                 | Default |
| ------------------ | --------------------------------------------------------------------------- | ------- |
| `--all`            | Move every agent that is on a host back, one at a time, and report each one | -       |
| `--offline`        | Do not reach the host: restore from this machine's copy only                | -       |
| `--keep-host-copy` | Leave the agent on the host too (it then has two owners)                    | -       |
| `--json`           | Output as JSON (for scripting)                                              | -       |

```bash
maestro-cli unlift <agent-id>
maestro-cli unlift <agent-id> --offline --json
```

## `maestro-cli federation`

List and reconnect the Federation peers the desktop app mirrors in its Left Bar

## `maestro-cli federation peers`

List the peers the desktop mirrors, with connection state and agent count

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation peers --json
```

## `maestro-cli federation station`

Manage the desktop's linked station groups

## `maestro-cli federation station list`

List linked stations and host groups with their IDs and connection and collapse state

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation station list --json
```

## `maestro-cli federation station link <remote-id>`

Show a reachable host's agents in a station group

| Option   | Description                                    | Default |
| -------- | ---------------------------------------------- | ------- |
| `--json` | Output linked stations as JSON (for scripting) | -       |

```bash
maestro-cli federation station link <remote-id>
```

## `maestro-cli federation station unlink <remote-id>`

Remove a station group and its automatically added rows from this desktop

| Option   | Description                                    | Default |
| -------- | ---------------------------------------------- | ------- |
| `--json` | Output linked stations as JSON (for scripting) | -       |

```bash
maestro-cli federation station unlink <remote-id>
```

## `maestro-cli federation station collapse <remote-id>`

Collapse a station's group in the Left Bar

| Option                    | Description                                    | Default |
| ------------------------- | ---------------------------------------------- | ------- |
| `--group <host-group-id>` | Target a group on the station                  | -       |
| `--json`                  | Output linked stations as JSON (for scripting) | -       |

```bash
maestro-cli federation station collapse <remote-id>
```

## `maestro-cli federation station expand <remote-id>`

Expand a station's group in the Left Bar

| Option                    | Description                                    | Default |
| ------------------------- | ---------------------------------------------- | ------- |
| `--group <host-group-id>` | Target a group on the station                  | -       |
| `--json`                  | Output linked stations as JSON (for scripting) | -       |

```bash
maestro-cli federation station expand <remote-id> --json
```

## `maestro-cli federation auto`

Show what automatic Federation did, waits on, or needs from you, per SSH remote and SSH agent (exit 1 when something needs you)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation auto --json
```

## `maestro-cli federation auto run`

Run an automatic Federation pass now: start stopped hosts, install where SSH agents need one, and move agents that pass every check

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation auto run --json
```

## `maestro-cli federation paired`

List paired zero-SSH Federation stations with transport and enabled status

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation paired --json
```

## `maestro-cli federation unpair <station-id>`

Remove a paired zero-SSH Federation station, unlink it, and forget its saved credential

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation unpair <station-id>
```

## `maestro-cli federation devices`

List the computers paired with this one for Federation, and whether their browser tabs may use its network

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation devices --json
```

## `maestro-cli federation network-access <device-id> <on|off>`

Let a paired computer's browser tabs open pages through this computer's network, or stop it. On asks the person at this computer first

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation network-access <device-id> off
```

## `maestro-cli federation links`

List the computers linked with this one, whether agents on both may reach each other, and the agents each shares

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation links --json
```

## `maestro-cli federation link-agents <computer-id> <on|off>`

Let every agent here and every agent on a linked computer consult and delegate to each other, or stop it. Both computers must turn it on. On asks the person at this computer first

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation link-agents <computer-id> off
```

## `maestro-cli federation agents`

List every agent the mirrored hosts run, and which ones the Left Bar shows

| Option          | Description                                    | Default |
| --------------- | ---------------------------------------------- | ------- |
| `--peer <peer>` | Only this peer                                 | -       |
| `--not-added`   | Only the agents the Left Bar does not show yet | -       |
| `--json`        | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli federation agents --not-added
maestro-cli federation agents --peer <peer> --json
```

## `maestro-cli federation add <agent>`

Add a host's agent (peer:agent) to the Left Bar, the same as Add Hosted Agent. Remove it with remove-agent; the host keeps it

| Option                | Description                                                | Default |
| --------------------- | ---------------------------------------------------------- | ------- |
| `-g, --group <group>` | Local group id or name for the row (default: ungrouped)    | -       |
| `--background`        | Add it without selecting it (Left Bar selection stays put) | -       |
| `--json`              | Output as JSON (for scripting)                             | -       |

```bash
maestro-cli federation add <peer>:<agent>
maestro-cli federation add <peer>:<agent> --group <group> --background --json
```

## `maestro-cli federation reconnect <peer>`

Force the desktop to reconnect to a peer and reload its agent list

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation reconnect <peer>
```

## `maestro-cli federation providers <peer>`

List AI providers detected on a connected Federation peer or station

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation providers <peer>
```

## `maestro-cli federation models <peer> <provider>`

List available models for a provider on a connected Federation peer or station

| Option      | Description                            | Default |
| ----------- | -------------------------------------- | ------- |
| `--refresh` | Bypass the remote provider model cache | -       |
| `--json`    | Output as JSON (for scripting)         | -       |

```bash
maestro-cli federation models <peer> claude-code
```

## `maestro-cli federation conflicts`

List hosted agents' settings that this machine and the host both changed (exit 1 while any wait)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation conflicts --json
```

## `maestro-cli federation resolve <agent> <field>`

Settle a settings conflict using its listed target: take the host's value, keep this machine's, or send a merged text

| Option           | Description                                          | Default |
| ---------------- | ---------------------------------------------------- | ------- |
| `--take <side>`  | host or local                                        | -       |
| `--value <text>` | A merged text to use instead (free-text fields only) | -       |
| `--json`         | Output as JSON (for scripting)                       | -       |

```bash
maestro-cli federation resolve <peer>:<agent> nudgeMessage --take host
maestro-cli federation resolve <peer>:<agent> nudgeMessage --value "<merged text>"
```

## `maestro-cli federation pair`

Discover and pair zero-SSH Federation stations

## `maestro-cli federation pair status`

Show current zero-SSH discovery and pairing status

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation pair status --json
```

## `maestro-cli federation pair start`

Start discovering remote Maestro hosts for zero-SSH pairing

| Option           | Description                    | Default |
| ---------------- | ------------------------------ | ------- |
| `--no-tailscale` | Disable Tailscale discovery    | -       |
| `--lan`          | Enable LAN (mDNS) discovery    | -       |
| `--json`         | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation pair start --lan
```

## `maestro-cli federation pair stop`

Stop zero-SSH discovery

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation pair stop
```

## `maestro-cli federation pair import <invitation>`

Import a host invitation URL or string for zero-SSH pairing

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation pair import <invitation>
```

## `maestro-cli federation pair request <key>`

Request pairing with a discovered candidate key

| Option             | Description                                  | Default |
| ------------------ | -------------------------------------------- | ------- |
| `--generation <n>` | Discovery generation number from pair status | -       |
| `--name <name>`    | Display name for the paired station          | -       |
| `--json`           | Output as JSON (for scripting)               | -       |

```bash
maestro-cli federation pair request <candidate-key> --name "Office Mac"
```

## `maestro-cli federation pair submit <pin>`

Submit the pairing PIN displayed on the remote Maestro host

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation pair submit <pin>
```

## `maestro-cli federation pair cancel`

Cancel an in-progress zero-SSH pairing handshake

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli federation pair cancel
```

## `maestro-cli install-command <provider>`

Print the command that installs a provider CLI (e.g. codex) on this platform, for an agent whose CLI is missing

| Option                  | Description                                                      | Default |
| ----------------------- | ---------------------------------------------------------------- | ------- |
| `--platform <platform>` | Target platform: darwin, linux, or win32 (default: this machine) | -       |
| `--json`                | Output as JSON (for scripting)                                   | -       |

```bash
maestro-cli install-command codex
maestro-cli install-command claude-code --platform linux --json
```

## `maestro-cli rollback [version]`

List earlier Maestro releases you can roll back to, or download one (e.g. 1.0.3) so the next restart installs it

| Option         | Description                                                                       | Default |
| -------------- | --------------------------------------------------------------------------------- | ------- |
| `--prerelease` | Include beta and RC releases (default: the "Include pre-release updates" setting) | -       |
| `--json`       | Output as JSON (for scripting)                                                    | -       |

```bash
maestro-cli rollback
maestro-cli rollback 1.0.3 --json
```

## `maestro-cli completions <shell>`

Print a shell completion script (bash, zsh, or fish)

```bash
maestro-cli completions zsh > ~/.zfunc/_maestro-cli
```

## `maestro-cli reference`

Print the full command reference (Markdown, or --format json)

| Option              | Description                                                   | Default |
| ------------------- | ------------------------------------------------------------- | ------- |
| `--format <format>` | Output format: md (default) or json                           | -       |
| `--all`             | Include the commands of Encore Features that are switched off | -       |

```bash
maestro-cli reference --format json
```

## `maestro-cli create-agent <name>`

Create a new agent in the Maestro desktop app. With --group, the agent starts from that group's defaults (see group-settings); flags you pass take precedence

| Option                             | Description                                                                                                                                                                                                                                | Default         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------- |
| `-d, --cwd <path>`                 | Working directory for the agent (required, unless --group names a group whose defaults set one)                                                                                                                                            | -               |
| `-t, --type <type>`                | Agent type (claude-code, codex, gemini-cli, antigravity, qwen3-coder, opencode, kilo, factory-droid, hermes, pi, copilot-cli, omp, grok)                                                                                                   | `"claude-code"` |
| `--kind <kind>`                    | Session kind: agent (default) \| conversation (Studio quick thread)                                                                                                                                                                        | -               |
| `-g, --group <id>`                 | Group to assign the agent to. The agent starts from the group's defaults (provider, model, environment variables, peers, ...), and every flag below overrides one                                                                          | -               |
| `--no-group-defaults`              | Create a bare agent in --group, ignoring the group's defaults (no effect without --group)                                                                                                                                                  | -               |
| `--nudge <message>`                | Nudge message appended to every message you type (not to dispatch or automation)                                                                                                                                                           | -               |
| `--auto-drive <instructions>`      | What a model answers for you when a turn ends; "on" starts from a default                                                                                                                                                                  | -               |
| `--auto-drive-model <source>`      | Model that reads the reply for Auto Drive: a `models assign` source (default: the auto-drive task's own)                                                                                                                                   | -               |
| `--new-session-message <message>`  | Message prefixed to first message in new sessions                                                                                                                                                                                          | -               |
| `--custom-path <path>`             | Custom binary path for the agent                                                                                                                                                                                                           | -               |
| `--custom-args <args>`             | Custom CLI arguments for the agent                                                                                                                                                                                                         | -               |
| `--env <KEY=VALUE>`                | Environment variable (repeatable)                                                                                                                                                                                                          | `[]`            |
| `--model <model>`                  | Model override (e.g., sonnet, opus; "auto" lets the model router pick the tier and effort of each turn)                                                                                                                                    | -               |
| `--effort <level>`                 | Effort/reasoning level override                                                                                                                                                                                                            | -               |
| `--cyber-access-program <program>` | Codex Cyber Access Program every turn requests: default (follow config.toml) \| standard (Daybreak off) \| daybreak_blue \| daybreak_red (Codex agents only; Daybreak needs account enrollment)                                            | -               |
| `--context-window <size>`          | Context window size in tokens                                                                                                                                                                                                              | -               |
| `--provider-path <path>`           | Custom provider path                                                                                                                                                                                                                       | -               |
| `--codex-transport <transport>`    | Codex transport: app-server (default, streams reasoning and enables steering) \| exec (Codex only)                                                                                                                                         | -               |
| `--control-mode <mode>`            | Control Mode: current (default) \| native (the provider's native protocol; local only)                                                                                                                                                     | -               |
| `--ssh-remote <id-or-name>`        | SSH remote (ID or name) for remote execution                                                                                                                                                                                               | -               |
| `--ssh-cwd <path>`                 | Working directory on the SSH remote (the agent runs there; defaults to --cwd)                                                                                                                                                              | -               |
| `--station <peer-or-station-id>`   | Create the agent on a federated station or peer (peer name, peer ID, or paired station ID)                                                                                                                                                 | -               |
| `--sync-history-to-remote <bool>`  | Sync history entries to .maestro/history/ on the remote host (true/false; requires --ssh-remote)                                                                                                                                           | -               |
| `--auto-run-folder <path>`         | Path to the agent Auto Run / playbooks folder (overrides the default &lt;cwd>/.maestro/playbooks)                                                                                                                                          | -               |
| `--gateway-url <url\|none>`        | Local Models gateway: an HTTP proxy this agent's provider traffic goes through, set as its base-URL variable at launch. Set the Maestro token proxy mode afterwards with update-agent --proxy-mode                                         | -               |
| `--model-source <target>`          | Where this agent's model runs: provider (the default), or &lt;source id>:&lt;model> for a model on a Local Models source (maestro-server for the Maestro model server; ids from models endpoints list). The agent keeps its provider's CLI | -               |
| `--model-source-context <tokens>`  | Context size the harness is told a --model-source source has (at least 40960; default: the model's catalog context on the Maestro model server, elsewhere the context the source reports for the model, else 40960)                        | -               |
| `--peer <agent:access>`            | Set one explicit peer row (repeatable): &lt;agent>:r (consult), :w (delegate), :rw, or :none (exclude the peer from a group, worktree or all-agents grant)                                                                                 | `[]`            |
| `--peer-note <agent:text>`         | Set the note on a peer row, the hint the agent reads for when to reach it (repeatable; needs a row)                                                                                                                                        | `[]`            |
| `--group-peers <r\|w\|rw\|off>`    | Grant access to every other agent in the same group, resolved live                                                                                                                                                                         | -               |
| `--worktree-peers <r\|w\|rw\|off>` | Grant access to the agent's worktree family, resolved live                                                                                                                                                                                 | -               |
| `--all-peers <r\|w\|rw\|off>`      | Grant access to every other agent, including agents created later, resolved live                                                                                                                                                           | -               |
| `--background`                     | Create the agent without selecting it (Left Bar selection stays put)                                                                                                                                                                       | -               |
| `--focus`                          | Select the new agent after creating it (default)                                                                                                                                                                                           | -               |
| `--json`                           | Output as JSON (for scripting)                                                                                                                                                                                                             | -               |

```bash
maestro-cli create-agent "API Worker" --cwd ~/code/api --type claude-code --group <group-id>
maestro-cli create-agent "Local Coder" --cwd . --model-source maestro-server:<model-id>
```

## `maestro-cli duplicate-agent <agent>`

Duplicate an agent with the same settings the Left Bar "Duplicate..." copies (read back with show agent &lt;id>)

| Option              | Description                                                                                  | Default |
| ------------------- | -------------------------------------------------------------------------------------------- | ------- |
| `-n, --name <name>` | Name for the copy (default: "&lt;source name> (Copy)")                                       | -       |
| `-g, --group <id>`  | Group ID or prefix for the copy (default: the source agent's group)                          | -       |
| `-d, --cwd <path>`  | Working directory for the copy (default: the source agent's; a remote path for an SSH agent) | -       |
| `--background`      | Create the copy without selecting it (Left Bar selection stays put)                          | -       |
| `--focus`           | Select the copy after creating it (default)                                                  | -       |
| `--json`            | Output as JSON (for scripting)                                                               | -       |

```bash
maestro-cli duplicate-agent <agent-id> --background
```

## `maestro-cli create-group <name>`

Create a new group in the Maestro desktop app

| Option                | Description                                                                                            | Default |
| --------------------- | ------------------------------------------------------------------------------------------------------ | ------- |
| `-e, --emoji <emoji>` | Emoji icon for the group                                                                               | -       |
| `--icon <icon-id>`    | Built-in icon ID (folder, briefcase, rocket, ...) or a plugin icon ID. Mutually exclusive with --emoji | -       |
| `--color <color>`     | Label color as #RRGGBB, or a plugin color ID                                                           | -       |
| `--parent <group-id>` | Create inside this root group                                                                          | -       |
| `--json`              | Output as JSON (for scripting)                                                                         | -       |

```bash
maestro-cli create-group "Backend" --emoji "🛠️" --color "#9146FF"
```

## `maestro-cli remove-group <group-id>`

Remove a group from the Maestro desktop app (agents inside are ungrouped, not deleted)

| Option        | Description                                               | Default |
| ------------- | --------------------------------------------------------- | ------- |
| `-f, --force` | Delete even if the group still has agents (ungroups them) | -       |
| `--json`      | Output as JSON (for scripting)                            | -       |

```bash
maestro-cli remove-group <group-id> --force
```

## `maestro-cli rename-group <group-id> <new-name>`

Rename a group in the Maestro desktop app

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli rename-group <group-id> "Platform"
```

## `maestro-cli update-group <group-id>`

Update a group's name, icon, color, parent, Left Bar visibility, or collapsed state in the Maestro desktop app

| Option                | Description                                                                                            | Default |
| --------------------- | ------------------------------------------------------------------------------------------------------ | ------- |
| `-n, --name <name>`   | New group name                                                                                         | -       |
| `-e, --emoji <emoji>` | Emoji icon for the group. Mutually exclusive with --icon                                               | -       |
| `--icon <icon-id>`    | Built-in icon ID (folder, briefcase, rocket, ...) or a plugin icon ID. Mutually exclusive with --emoji | -       |
| `--color <color>`     | Label color as #RRGGBB, or a plugin color ID                                                           | -       |
| `--parent <group-id>` | Move the group inside this root group                                                                  | -       |
| `--clear-emoji`       | Reset the emoji to the default folder                                                                  | -       |
| `--clear-icon`        | Remove the icon                                                                                        | -       |
| `--clear-color`       | Remove the label color                                                                                 | -       |
| `--clear-parent`      | Promote the group to the top level                                                                     | -       |
| `--hide`              | Park the group out of the Left Bar. Its agents stay reachable through search and the switcher          | -       |
| `--show`              | Bring a hidden group back into the Left Bar                                                            | -       |
| `--collapse`          | Fold the group in the Left Bar so its agents are tucked away                                           | -       |
| `--expand`            | Unfold a collapsed group in the Left Bar                                                               | -       |
| `--json`              | Output as JSON (for scripting)                                                                         | -       |

```bash
maestro-cli update-group <group-id> --name "Platform" --hide
```

## `maestro-cli create-worktree`

Create a new agent in a git worktree branched off an existing parent agent

| Option                 | Description                                                                                                        | Default |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ | ------- |
| `-a, --agent <id>`     | Parent agent ID the worktree branches from (use "maestro-cli list agents" to find IDs)                             | -       |
| `-b, --branch <name>`  | Branch name for the worktree (created if it does not exist)                                                        | -       |
| `--base-branch <name>` | Ref the new branch is based on when it does not yet exist (e.g. "rc" or "main"). Defaults to the parent repo HEAD. | -       |
| `-m, --message <text>` | Optional initial prompt to dispatch to the new agent after creation                                                | -       |
| `--background`         | Create the agent without selecting it (Left Bar selection stays put)                                               | -       |
| `--focus`              | Select the new worktree agent after creating it (default)                                                          | -       |
| `--json`               | Output as JSON (for scripting)                                                                                     | -       |

```bash
maestro-cli create-worktree --agent <agent-id> --branch feat/search --base-branch main
```

## `maestro-cli remove-agent <agent-id>`

Remove an agent from the Maestro desktop app, or, given peer:agent, from that peer's host

| Option    | Description                                                                 | Default |
| --------- | --------------------------------------------------------------------------- | ------- |
| `--force` | Remove it even while it runs a turn (the turn stops and its answer is lost) | -       |
| `--json`  | Output as JSON (for scripting)                                              | -       |

```bash
maestro-cli remove-agent <agent-id>
```

## `maestro-cli update-agent <agent-id>`

Update an existing agent's group, working directory, and per-agent settings

| Option                                  | Description                                                                                                                                                                                                                                                                                                                                                   | Default |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `-g, --group <id>`                      | Move the agent to this group (use "none" to ungroup; supports partial IDs)                                                                                                                                                                                                                                                                                    | -       |
| `-d, --cwd <path>`                      | Change the agent's working directory (resolved to absolute; agent must be stopped)                                                                                                                                                                                                                                                                            | -       |
| `--ssh-remote <id-or-name>`             | Set the SSH remote (ID or name) for remote execution (use "none" to revert to local; agent must be stopped)                                                                                                                                                                                                                                                   | -       |
| `--ssh-cwd <path>`                      | Working directory override on the SSH remote                                                                                                                                                                                                                                                                                                                  | -       |
| `--sync-history-to-remote <bool>`       | Sync history entries to .maestro/history/ on the remote host (true/false)                                                                                                                                                                                                                                                                                     | -       |
| `--nudge <message>`                     | Nudge message appended to every message you type (not to dispatch or automation; empty string clears)                                                                                                                                                                                                                                                         | -       |
| `--auto-drive <instructions>`           | What a model answers for you when a turn ends, or "on" / "off" (empty string removes it)                                                                                                                                                                                                                                                                      | -       |
| `--auto-drive-model <source>`           | Model that reads the reply for Auto Drive: a `models assign` source, or "default" for the auto-drive task's own                                                                                                                                                                                                                                               | -       |
| `--peer-description <text>`             | This agent's specialty advertised to its peers (empty string clears)                                                                                                                                                                                                                                                                                          | -       |
| `--new-session-message <message>`       | Message prefixed to the first message of new sessions (empty string clears)                                                                                                                                                                                                                                                                                   | -       |
| `--custom-path <path>`                  | Override the agent binary path (empty string clears)                                                                                                                                                                                                                                                                                                          | -       |
| `--custom-args <args>`                  | Custom CLI arguments for the agent (empty string clears)                                                                                                                                                                                                                                                                                                      | -       |
| `--env <KEY=VALUE>`                     | Set an environment variable (repeatable; replaces the env map)                                                                                                                                                                                                                                                                                                | `[]`    |
| `--clear-env`                           | Clear all per-agent environment variables                                                                                                                                                                                                                                                                                                                     | -       |
| `--gateway-url <url\|none>`             | Local Models gateway: an HTTP proxy this agent's provider traffic goes through, set as its base-URL variable at launch ("none" clears)                                                                                                                                                                                                                        | -       |
| `--model-source <target>`               | Where this agent's model runs: provider (its provider's own model; clears a target), or &lt;source id>:&lt;model> for a model on a Local Models source (maestro-server for the Maestro model server; ids from models endpoints list). Check it with agent test-run-on                                                                                         | -       |
| `--model-source-context <tokens>`       | Context size the harness is told the model source has (at least 40960). Alone, it changes the context of the agent's current model source                                                                                                                                                                                                                     | -       |
| `--proxy-mode <mode>`                   | Maestro token proxy for this agent: off \| passthrough \| compress \| compress-early. Any mode but off points the gateway at the proxy; off clears it. compress shortens a tool result after the model has read it once; compress-early shortens it before, so the model works from the shortened output (requires the desktop app)                           | -       |
| `--proxy-retrieval <on\|off>`           | Whether the model of this agent may ask the Maestro token proxy for the original lines of a tool result it shortened (the retrieve_compressed_original tool). On by default, and used only while the proxy mode is compress or compress-early: compress-early then cuts long command output to an excerpt. Read it with show agent (requires the desktop app) | -       |
| `--tier <tier=target>`                  | Where a low, medium or high task of this agent launches (repeatable): low=&lt;source id>:&lt;model>, high=provider:&lt;model>, medium=provider (the provider, on the agent's own model), or low=default to follow the harness default again. Read them with show agent                                                                                        | `[]`    |
| `--background-requests <target>`        | Where the Maestro token proxy sends this agent's side requests (titles, summaries): &lt;source id>:&lt;model> for a model on a source that serves the Anthropic Messages route, or none. Claude Code agents on the token proxy only                                                                                                                           | -       |
| `--system-one <on\|off>`                | Whether this agent may ask System One with maestro-cli s1: off switches it off for this agent only, on follows "Let agents use System One" (default on)                                                                                                                                                                                                       | -       |
| `--peer <agent:access>`                 | Set one explicit peer row (repeatable): &lt;agent>:r (consult), :w (delegate), :rw, or :none (exclude the peer from a group, worktree or all-agents grant)                                                                                                                                                                                                    | `[]`    |
| `--peer-note <agent:text>`              | Set the note on a peer row, the hint the agent reads for when to reach it (repeatable; needs a row, empty text clears)                                                                                                                                                                                                                                        | `[]`    |
| `--remove-peer <agent>`                 | Delete a peer row (repeatable). Not the same as :none: a deleted row lets the group and worktree grants apply again                                                                                                                                                                                                                                           | `[]`    |
| `--group-peers <r\|w\|rw\|off>`         | Grant access to every other agent in the same group, resolved live (off clears)                                                                                                                                                                                                                                                                               | -       |
| `--worktree-peers <r\|w\|rw\|off>`      | Grant access to the agent's worktree family: parent, sibling and child worktrees, resolved live (off clears)                                                                                                                                                                                                                                                  | -       |
| `--all-peers <r\|w\|rw\|off>`           | Grant access to every other agent, including agents created later, resolved live (off clears)                                                                                                                                                                                                                                                                 | -       |
| `--model <model>`                       | Model override (e.g. sonnet, opus; "auto" lets the model router pick per turn; empty string clears)                                                                                                                                                                                                                                                           | -       |
| `--effort <level>`                      | Effort/reasoning level override (empty string clears)                                                                                                                                                                                                                                                                                                         | -       |
| `--cyber-access-program <program>`      | Codex Cyber Access Program every turn requests: default (clears; follow config.toml) \| standard (Daybreak off) \| daybreak_blue \| daybreak_red (Codex agents only; Daybreak needs account enrollment)                                                                                                                                                       | -       |
| `--context-window <size>`               | Context window size in tokens (0 or "none" clears)                                                                                                                                                                                                                                                                                                            | -       |
| `--token-source <mode>`                 | Claude token source: api \| tui \| dynamic (Claude Code agents only)                                                                                                                                                                                                                                                                                          | -       |
| `--maestro-p-path <path>`               | Override the maestro-p binary path (empty string clears)                                                                                                                                                                                                                                                                                                      | -       |
| `--codex-transport <transport>`         | Codex transport: app-server (default, streams reasoning and enables steering) \| exec (Codex only)                                                                                                                                                                                                                                                            | -       |
| `--control-mode <mode>`                 | Control Mode: current (default) \| native (the provider's native protocol; local only)                                                                                                                                                                                                                                                                        | -       |
| `--bookmark <bool>`                     | Bookmark the agent in the Left Bar (true/false)                                                                                                                                                                                                                                                                                                               | -       |
| `--browser-tunnel <bool>`               | Load the browser tabs of a remote or hosted agent through its machine, so localhost is that machine (true/false, default true)                                                                                                                                                                                                                                | -       |
| `--retry-on-availability <bool>`        | Agent Resilience: resend a turn the provider refused as overloaded (true/false; "default" drops the choice, which is on)                                                                                                                                                                                                                                      | -       |
| `--retry-on-token-exhaustion <bool>`    | Agent Resilience: resend a turn refused for a spent quota once it resets (true/false; "default" drops the choice, which is on)                                                                                                                                                                                                                                | -       |
| `--codex-auto-reset <bool>`             | Spend a Codex rate-limit reset credit when the quota is exhausted (true/false; "default" drops the choice; Codex only)                                                                                                                                                                                                                                        | -       |
| `--codex-keep-alive <bool>`             | Renew this agent's Codex login while it is idle (true/false; "default" drops the choice, which is on; Codex only)                                                                                                                                                                                                                                             | -       |
| `--additional-dir <path[:access]>`      | A directory outside the working directory the agent may use (repeatable; replaces the list): &lt;path> is read-only, &lt;path>:rw adds write                                                                                                                                                                                                                  | `[]`    |
| `--clear-additional-dirs`               | Remove every additional directory                                                                                                                                                                                                                                                                                                                             | -       |
| `--env-park <KEY>`                      | Switch an environment variable off without deleting it (repeatable): kept and editable, never spawned with                                                                                                                                                                                                                                                    | `[]`    |
| `--env-unpark <KEY>`                    | Switch a parked environment variable back on (repeatable)                                                                                                                                                                                                                                                                                                     | `[]`    |
| `--share-history-to-project-dir <bool>` | Mirror History entries into the local project's .maestro/history/ (true/false; for an agent another Maestro controls; agent must be stopped)                                                                                                                                                                                                                  | -       |
| `--kind <kind>`                         | Session kind: agent \| conversation (use "agent" to promote a thread to a long-lasting agent)                                                                                                                                                                                                                                                                 | -       |
| `--archive`                             | Archive a Studio thread (stops running work, keeps history restorable)                                                                                                                                                                                                                                                                                        | -       |
| `--unarchive`                           | Restore an archived Studio thread                                                                                                                                                                                                                                                                                                                             | -       |
| `--provider <type>`                     | Switch to another provider; tabs keep their transcripts and start fresh conversations there                                                                                                                                                                                                                                                                   | -       |
| `--convert`                             | With --provider: also convert owned conversations and selected project knowledge (opt-in; implied by the translation options below)                                                                                                                                                                                                                           | -       |
| `--project-resources`                   | Install native project resources and add local git exclude entries                                                                                                                                                                                                                                                                                            | -       |
| `--force`                               | Alias for --accept-translation-limitations                                                                                                                                                                                                                                                                                                                    | -       |
| `--dry-run`                             | Plan provider migration without native writes (requires --provider)                                                                                                                                                                                                                                                                                           | -       |
| `--accept-translation-limitations`      | Accept the reported unverified or partial conversion limitations                                                                                                                                                                                                                                                                                              | -       |
| `--migration <action>`                  | Migration operation: plan \| apply \| status \| recover \| rollback                                                                                                                                                                                                                                                                                           | -       |
| `--migration-plan <id>`                 | Use the reviewed plan or inspect/recover a specific operation ID                                                                                                                                                                                                                                                                                              | -       |
| `--translation-resource <path>`         | Select one user-level resource (repeatable; no account-global import)                                                                                                                                                                                                                                                                                         | `[]`    |
| `--json`                                | Output as JSON (for scripting)                                                                                                                                                                                                                                                                                                                                | -       |

```bash
maestro-cli update-agent <agent-id> --model opus --effort high
maestro-cli update-agent <agent-id> --provider codex --convert --accept-translation-limitations
maestro-cli update-agent <agent-id> --model-source maestro-server:<model-id> --model-source-context 65536
maestro-cli update-agent <agent-id> --peer docs-agent:r --remove-peer legacy-agent
```

## `maestro-cli rename-agent <agent-id> <new-name>`

Rename an agent in the Maestro desktop app

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli rename-agent <agent-id> "API Worker"
```

## `maestro-cli bookmark <agent-id>`

Bookmark an agent (pins it to the Left Bar's Bookmarks section)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli bookmark <agent-id>
```

## `maestro-cli unbookmark <agent-id>`

Remove an agent's bookmark

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli unbookmark <agent-id>
```

## `maestro-cli focus-agent <agent-id>`

Focus (select) an agent in the Maestro desktop UI

| Option        | Description                                                                  | Default |
| ------------- | ---------------------------------------------------------------------------- | ------- |
| `--tab <tab>` | Also focus this AI tab of the agent: its ID, a unique ID prefix, or its name | -       |
| `--json`      | Output as JSON (for scripting)                                               | -       |

```bash
maestro-cli focus-agent <agent-id> --tab <tab-id>
```

## `maestro-cli switch-mode <agent-id> <mode>`

Switch an agent between "ai" and "terminal" mode

| Option         | Description                                                                                           | Default |
| -------------- | ----------------------------------------------------------------------------------------------------- | ------- |
| `--background` | Refuse the switch if the agent is the one on screen, rather than changing what the user is looking at | -       |
| `--focus`      | Switch even when the agent is the one on screen (default)                                             | -       |
| `--json`       | Output as JSON (for scripting)                                                                        | -       |

```bash
maestro-cli switch-mode <agent-id> terminal --background
```

## `maestro-cli interrupt <agent-id>`

Stop an agent's running turn (every busy tab, like the Stop pill), or one tab's with --tab

| Option           | Description                                               | Default |
| ---------------- | --------------------------------------------------------- | ------- |
| `--tab <tab-id>` | Stop only this tab (exact id, unique prefix, or "active") | -       |
| `--json`         | Output as JSON (for scripting)                            | -       |

```bash
maestro-cli interrupt <agent-id> --tab active
```

## `maestro-cli clear-error <agent-id>`

Clear an agent's errors on every tab, like Clear Error in the Left Bar right-click menu

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli clear-error <agent-id>
```

## `maestro-cli delegation`

Read which agents may consult or delegate to which (the Delegation Graph)

## `maestro-cli delegation graph`

Print the Delegation Graph: every agent, whom it may consult or delegate to, and who reaches it

| Option             | Description                                                              | Default |
| ------------------ | ------------------------------------------------------------------------ | ------- |
| `-g, --group <id>` | Only one agent group, and the agents outside it that an edge joins to it | -       |
| `--json`           | Output the graph model (nodes and edges) as JSON                         | -       |

```bash
maestro-cli delegation graph
maestro-cli delegation graph --group <group-id> --json
```

## `maestro-cli group-settings <group-id>`

Show a group's defaults (what a new agent in it starts with) and its Left Bar pill label

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli group-settings <group-id> --json
```

## `maestro-cli update-group-settings <group-id>`

Set a group's defaults for new agents and its pill label (requires the desktop app). Existing agents change only with --publish

| Option                                            | Description                                                                                                                                                                                                      | Default |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--provider <type>`                               | Default provider for new agents (use "none" for no default; switching resets the profile's provider-bound values)                                                                                                | -       |
| `-d, --cwd <path>`                                | Default working directory (empty string clears)                                                                                                                                                                  | -       |
| `--nudge <message>`                               | Nudge message appended to every message (empty string clears)                                                                                                                                                    | -       |
| `--auto-drive <instructions>`                     | What a model answers for you when a turn ends, or "on" / "off" (empty string removes it)                                                                                                                         | -       |
| `--auto-drive-model <source>`                     | Model that reads the reply for Auto Drive: a `models assign` source, or "default" for the auto-drive task's own                                                                                                  | -       |
| `--new-session-message <message>`                 | Message prefixed to the first message of new sessions (empty string clears)                                                                                                                                      | -       |
| `--custom-path <path>`                            | Override the agent binary path (empty string clears)                                                                                                                                                             | -       |
| `--custom-args <args>`                            | Custom CLI arguments for the agent (empty string clears)                                                                                                                                                         | -       |
| `--env <KEY=VALUE>`                               | Set an environment variable (repeatable; replaces the env map)                                                                                                                                                   | `[]`    |
| `--clear-env`                                     | Clear all environment variable defaults                                                                                                                                                                          | -       |
| `--gateway-url <url\|none>`                       | Local Models gateway URL ("none" clears). Not combinable with --proxy-mode                                                                                                                                       | -       |
| `--model-source <target>`                         | Where new agents run their model: provider, or &lt;source id>:&lt;model> on a Local Models source                                                                                                                | -       |
| `--model-source-context <tokens>`                 | Context size the harness is told the model source has (at least 40960)                                                                                                                                           | -       |
| `--proxy-mode <mode>`                             | Maestro token proxy for new agents: off \| passthrough \| compress \| compress-early                                                                                                                             | -       |
| `--tier <tier=target>`                            | Where a low, medium or high task launches (repeatable): low=&lt;source id>:&lt;model>, high=provider:&lt;model>, medium=provider, or low=default                                                                 | `[]`    |
| `--background-requests <target>`                  | Where the token proxy sends side requests: &lt;source id>:&lt;model>, or none                                                                                                                                    | -       |
| `--system-one <on\|off>`                          | Whether new agents may ask System One: off switches it off for them                                                                                                                                              | -       |
| `--peer <agent:access>`                           | Set one explicit peer row (repeatable): &lt;agent>:r, :w, :rw, or :none                                                                                                                                          | `[]`    |
| `--peer-note <agent:text>`                        | Set the note on a peer row (repeatable; needs a row, empty text clears)                                                                                                                                          | `[]`    |
| `--remove-peer <agent>`                           | Delete a peer row (repeatable). Not the same as :none                                                                                                                                                            | `[]`    |
| `--group-peers <r\|w\|rw\|off>`                   | Grant access to every other agent in the same group                                                                                                                                                              | -       |
| `--worktree-peers <r\|w\|rw\|off>`                | Grant access to the agent's worktree family                                                                                                                                                                      | -       |
| `--all-peers <r\|w\|rw\|off>`                     | Grant access to every other agent                                                                                                                                                                                | -       |
| `--model <model>`                                 | Default model ("auto" lets the model router pick; empty string clears)                                                                                                                                           | -       |
| `--effort <level>`                                | Default effort/reasoning level (empty string clears)                                                                                                                                                             | -       |
| `--context-window <size>`                         | Default context window in tokens (0 or "none" clears)                                                                                                                                                            | -       |
| `--token-source <mode>`                           | Claude token source: api \| tui \| dynamic (needs the Claude Code provider)                                                                                                                                      | -       |
| `--maestro-p-path <path>`                         | Override the maestro-p binary path (empty string clears)                                                                                                                                                         | -       |
| `--codex-transport <transport>`                   | Codex transport: exec \| app-server (needs the Codex provider)                                                                                                                                                   | -       |
| `--ssh-remote <id>`                               | Default SSH remote for new agents, by id or name (use "none" for local execution)                                                                                                                                | -       |
| `--ssh-cwd <path>`                                | Working directory override on the SSH remote                                                                                                                                                                     | -       |
| `--sync-history-to-remote <bool>`                 | Sync history entries to .maestro/history/ on the remote host (true/false)                                                                                                                                        | -       |
| `--short-label <text>`                            | Text for the pill drawn beside the group's bookmarked agents, at most 12 characters (empty string returns to the automatic abbreviation). Display only: never copied or published                                | -       |
| `--lead <agent\|none>`                            | Set the Group Lead: a member agent (id, id prefix or name), or "none" for no lead. A property of the group: never copied or published                                                                            | -       |
| `--clear`                                         | Remove the defaults entirely. Does not touch --short-label, which is group display state and not an agent default. Cannot be combined with other defaults or --publish                                           | -       |
| `--publish`                                       | Also write this call's changes into the agents already in the group (provider, working directory and SSH remote are never written; env vars merge by key, lists replace). Needs --yes unless you answer a prompt | -       |
| `--yes`                                           | Confirm a --publish without asking                                                                                                                                                                               | -       |
| `--onboarding <on\|off\|clear>`                   | Onboarding: the prompt the group runs when an agent joins it. on/off keeps the prompt; clear removes the hook                                                                                                    | -       |
| `--onboarding-prompt <text\|@file>`               | The Onboarding prompt (\{\{VARIABLES\}\} allowed). @path reads it from a file                                                                                                                                    | -       |
| `--onboarding-events <list>`                      | Which agents fire Onboarding, comma separated: agent, worktree                                                                                                                                                   | -       |
| `--onboarding-runs-in <self\|agent>`              | The agent that runs the Onboarding prompt: self (the agent itself) or another agent by id or name                                                                                                                | -       |
| `--onboarding-tab <name>`                         | Tab name the Onboarding prompt runs in (empty string resets)                                                                                                                                                     | -       |
| `--onboarding-tier <default\|low\|medium\|high>`  | Model tier the Onboarding turn runs at                                                                                                                                                                           | -       |
| `--offboarding <on\|off\|clear>`                  | Offboarding: the prompt the group runs when an agent leaves it. on/off keeps the prompt; clear removes the hook                                                                                                  | -       |
| `--offboarding-prompt <text\|@file>`              | The Offboarding prompt (\{\{VARIABLES\}\} allowed). @path reads it from a file                                                                                                                                   | -       |
| `--offboarding-events <list>`                     | Which agents fire Offboarding, comma separated: agent, worktree                                                                                                                                                  | -       |
| `--offboarding-runs-in <self\|agent>`             | The agent that runs the Offboarding prompt: self (the agent itself) or another agent by id or name                                                                                                               | -       |
| `--offboarding-tab <name>`                        | Tab name the Offboarding prompt runs in (empty string resets)                                                                                                                                                    | -       |
| `--offboarding-tier <default\|low\|medium\|high>` | Model tier the Offboarding turn runs at                                                                                                                                                                          | -       |
| `--offboarding-timeout <minutes>`                 | Minutes removal waits for the Offboarding turn before it goes ahead (1-60, empty string resets to 5)                                                                                                             | -       |
| `--json`                                          | Output as JSON (for scripting)                                                                                                                                                                                   | -       |

```bash
maestro-cli update-group-settings <group-id> --provider claude-code --model opus
maestro-cli update-group-settings <group-id> --short-label "API" --publish --yes
maestro-cli update-group-settings <group-id> --onboarding on --onboarding-prompt @onboard.md --onboarding-tier low
maestro-cli update-group-settings <group-id> --offboarding on --offboarding-prompt "Stop the servers you started" --offboarding-timeout 10
```

## `maestro-cli run-group-lifecycle <group-id> <stage>`

Run a group's Onboarding or Offboarding prompt now on one of its agents (requires the desktop app). Removes nothing

| Option             | Description                                             | Default |
| ------------------ | ------------------------------------------------------- | ------- |
| `-a, --agent <id>` | The agent the prompt is about (it must be in the group) | -       |
| `--json`           | Output as JSON (for scripting)                          | -       |

```bash
maestro-cli run-group-lifecycle <group-id> onboarding --agent <agent-id>
```

## `maestro-cli agent`

Act on one agent

## `maestro-cli agent test-run-on <agent-id>`

Send one short read-only turn through the agent's harness on its model source and report the reply (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli agent test-run-on <agent-id> --json
```

## `maestro-cli agent footprint [agent-id]`

Audit what could be adding to an agent's prompt: instruction files, memory, skills and MCP servers on disk (size estimates, activation unknown), and the text Maestro's settings add (sized as configured now, delivery unknown). For a local Claude Code agent, also measures what its recent sessions loaded at their start and what went unused. Read only; counts nothing as savings. Defaults to the agent this runs under

| Option       | Description                                                     | Default |
| ------------ | --------------------------------------------------------------- | ------- |
| `--days <n>` | Days of sessions the measured part covers, 1 to 90 (default: 7) | -       |
| `--json`     | Output as JSON (for scripting)                                  | -       |

```bash
maestro-cli agent footprint <agent-id>
maestro-cli agent footprint <agent-id> --days 30
maestro-cli agent footprint --json
```

## `maestro-cli live`

Read or switch Live mode (the web interface other devices on the network can open)

## `maestro-cli live status`

Show whether Live mode is on, its web interface URL, and Remote Control

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli live status --json
```

## `maestro-cli live on`

Turn Live mode on, as the LIVE pill does (no-op when already on; answers with the status)

| Option         | Description                                                          | Default |
| -------------- | -------------------------------------------------------------------- | ------- |
| `--tunnel`     | Also start Remote Control (the Cloudflare tunnel; needs cloudflared) | -       |
| `--background` | Accepted for uniformity; Live mode moves no view                     | -       |
| `--json`       | Output as JSON (for scripting)                                       | -       |

```bash
maestro-cli live on --background
```

## `maestro-cli live off`

Turn Live mode off and stop Remote Control, as the LIVE pill does (no-op when already off)

| Option         | Description                                      | Default |
| -------------- | ------------------------------------------------ | ------- |
| `--background` | Accepted for uniformity; Live mode moves no view | -       |
| `--json`       | Output as JSON (for scripting)                   | -       |

```bash
maestro-cli live off --background
```

## `maestro-cli live disconnect-all`

Cut off everyone who has the web link, as the Remote Control modal's "Disconnect Everyone" does: new access token, all browsers and voice devices disconnected, Web Login sessions ended

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli live disconnect-all
```

## `maestro-cli live tunnel <state>`

Start (on) or stop (off) Remote Control, the Cloudflare tunnel to the web interface. "on" needs Live mode on.

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli live tunnel off
```

## `maestro-cli live tunnel-config`

Show, set, or clear your own Cloudflare tunnel, so the remote URL stays the same across restarts. No options shows it.

| Option                | Description                                                                       | Default |
| --------------------- | --------------------------------------------------------------------------------- | ------- |
| `--hostname <host>`   | Public hostname routed to the tunnel (e.g. maestro.example.com)                   | -       |
| `--token <token>`     | Tunnel token from the Cloudflare dashboard (visible in `ps`; prefer --token-file) | -       |
| `--token-file <path>` | Read the tunnel token from a file                                                 | -       |
| `--name <tunnel>`     | Name or UUID of a tunnel made with `cloudflared tunnel create`                    | -       |
| `--clear`             | Forget the named tunnel and go back to quick tunnels                              | -       |
| `--json`              | Output as JSON (for scripting)                                                    | -       |

```bash
maestro-cli live tunnel-config --hostname maestro.example.com --token-file ./tunnel-token
maestro-cli live tunnel-config --clear
```

## `maestro-cli live stable-link [action]`

One fixed Remote Control address through runmaestro.ai, free and with no account: "on", "off" (runmaestro.ai forgets it), or "rotate" (new link, the old one stops working). No action shows it.

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli live stable-link on
```

## `maestro-cli live https [state]`

Also serve the web interface over HTTPS on the local network, with a self-signed certificate: "on" or "off". No argument shows it.

| Option          | Description                                                   | Default |
| --------------- | ------------------------------------------------------------- | ------- |
| `--port <port>` | HTTPS port (default 8443); alone, it moves HTTPS to this port | -       |
| `--json`        | Output as JSON (for scripting)                                | -       |

```bash
maestro-cli live https on --port 8443
```

## `maestro-cli tab`

Manage an agent's tabs in the desktop app

## `maestro-cli tab new`

Open a new tab for an agent (optionally seeded with a prompt)

| Option                | Description                                                     | Default |
| --------------------- | --------------------------------------------------------------- | ------- |
| `-a, --agent <id>`    | Target agent ID                                                 | -       |
| `-p, --prompt <text>` | Seed the new AI tab with this prompt                            | -       |
| `--background`        | Create the tab without moving the view (agent and tab stay put) | -       |
| `--focus`             | Switch to the new tab after creating it (default)               | -       |
| `--json`              | Output as JSON (for scripting)                                  | -       |

```bash
maestro-cli tab new --agent <agent-id> --prompt "Review the API layer" --background
```

## `maestro-cli tab close <tab-id>`

Close a tab (owning agent is resolved automatically)

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab close <tab-id>
```

## `maestro-cli tab rename <tab-id> <new-name>`

Rename a tab

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab rename <tab-id> "Docs"
```

## `maestro-cli tab delete-message <tab-id> <message-id>`

Delete a message you sent and the reply after it, from the tab and the agent's context (a hosted agent's on its host, for every client)

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab delete-message <tab-id> <message-id>
```

## `maestro-cli tab star <tab-id>`

Star a tab

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab star <tab-id>
```

## `maestro-cli tab unstar <tab-id>`

Unstar a tab

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab unstar <tab-id>
```

## `maestro-cli tab unread <tab-id>`

Mark a tab unread (flags it for the human in the tab bar)

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab unread <tab-id>
```

## `maestro-cli tab read <tab-id>`

Clear a tab's unread marker

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab read <tab-id>
```

## `maestro-cli tab save-to-history <tab-id> <bool>`

Enable/disable synopsizing this tab's completions into History (true/false)

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab save-to-history <tab-id> false
```

## `maestro-cli tab show <tab-id>`

Show one tab's settings (model, effort, cyber access, thinking, access, history)

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab show active --agent <agent-id>
```

## `maestro-cli tab thinking <tab-id> <mode>`

Set the thinking display: off, on, sticky, or cycle

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab thinking <tab-id> sticky
```

## `maestro-cli tab read-only <tab-id> <bool>`

Put the tab in read-only/plan mode so the agent cannot modify files

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab read-only <tab-id> true
```

## `maestro-cli tab model <tab-id> <model>`

Override the model for this tab ("inherit" clears the override; "auto" lets the model router pick the tier and effort of each turn)

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab model <tab-id> opus
maestro-cli tab model <tab-id> inherit
```

## `maestro-cli tab model-source <tab-id> <source>`

Run this tab on a model source: &lt;source id>:&lt;model> (Ollama, LM Studio, the Maestro server), "provider" for its provider's own models, or "inherit" to follow the agent's model source

| Option               | Description                                                           | Default |
| -------------------- | --------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`   | Whose active tab, when &lt;tab-id> is "active"                        | -       |
| `--json`             | Output as JSON (for scripting)                                        | -       |
| `--context <tokens>` | Context size for a source model (default: where the picker starts it) | -       |

```bash
maestro-cli tab model-source <tab-id> <source-id>:qwen3:latest
maestro-cli tab model-source <tab-id> provider
maestro-cli tab model-source <tab-id> inherit
```

## `maestro-cli tab effort <tab-id> <level>`

Override the effort/reasoning level for this tab ("inherit" clears it)

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab effort <tab-id> high
```

## `maestro-cli tab cyber-access <tab-id> <program>`

Override the Codex Cyber Access Program for this tab: standard (Daybreak off) | daybreak_blue | daybreak_red ("inherit" clears it)

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab cyber-access <tab-id> daybreak_blue
```

## `maestro-cli tab enter-to-send <tab-id> <bool>`

Per-tab send key: true = Enter, false = Cmd+Enter, "inherit" = global setting

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab enter-to-send <tab-id> false
```

## `maestro-cli tab move <tab-id> <position>`

Move a tab to a position in its agent's tab bar (0-based, or "first"/"last")

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab move <tab-id> first
```

## `maestro-cli tab suggest-cleanup`

Suggest tabs to close, snooze, or wake across every agent (read-only; uses the Tab cleanup Local Models assignment)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli tab suggest-cleanup --json
```

## `maestro-cli tab refresh <tab-id>`

Reload a tab from its provider session on disk, after turns that ran outside Maestro (Refresh Session from Disk)

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab refresh <tab-id>
```

## `maestro-cli tab closed`

List the closed tabs an agent can reopen, newest first (index 0 = Cmd+Shift+T)

| Option             | Description                                                                 | Default |
| ------------------ | --------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose closed tabs (default: the agent selected in the desktop)              | -       |
| `--all`            | Every agent's closed tabs, grouped by agent (agents with none are left out) | -       |
| `--json`           | Output as JSON (for scripting)                                              | -       |

```bash
maestro-cli tab closed --agent <agent-id> --json
```

## `maestro-cli tab reopen`

Reopen a closed tab (default: the newest, as Cmd+Shift+T) and print its tab id

| Option             | Description                                                      | Default |
| ------------------ | ---------------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose closed tabs (default: the agent selected in the desktop)   | -       |
| `--index <n>`      | Position from "tab closed" (0 = newest)                          | -       |
| `--tab <tab-id>`   | The id the tab had when it was closed (exact or unique prefix)   | -       |
| `--background`     | Restore the tab without moving the view (agent and tab stay put) | -       |
| `--focus`          | Switch to the restored tab (default)                             | -       |
| `--json`           | Output as JSON (for scripting)                                   | -       |

```bash
maestro-cli tab reopen --agent <agent-id> --index 0 --background
```

## `maestro-cli tab pins`

Read and change an AI tab's pinned messages (default: list them)

## `maestro-cli tab pins list`

List a tab's pinned messages in transcript order

| Option               | Description                                                     | Default |
| -------------------- | --------------------------------------------------------------- | ------- |
| `-t, --tab <tab-id>` | The AI tab (exact, unique prefix, or "active"; default: active) | -       |
| `-a, --agent <id>`   | Whose active tab, when the tab is "active"                      | -       |
| `--json`             | Output as JSON (for scripting)                                  | -       |

```bash
maestro-cli tab pins list --agent <agent-id>
```

## `maestro-cli tab pins add [message-id]`

Pin a message by transcript entry id, or the newest one with --last

| Option               | Description                                                     | Default |
| -------------------- | --------------------------------------------------------------- | ------- |
| `-t, --tab <tab-id>` | The AI tab (exact, unique prefix, or "active"; default: active) | -       |
| `-a, --agent <id>`   | Whose active tab, when the tab is "active"                      | -       |
| `--json`             | Output as JSON (for scripting)                                  | -       |
| `--last <who>`       | Pin the newest message of this kind: user or agent              | -       |

```bash
maestro-cli tab pins add <message-id> --agent <agent-id>
```

## `maestro-cli tab pins remove <pin-id>`

Unpin a message (pin id: exact or unique prefix)

| Option               | Description                                                     | Default |
| -------------------- | --------------------------------------------------------------- | ------- |
| `-t, --tab <tab-id>` | The AI tab (exact, unique prefix, or "active"; default: active) | -       |
| `-a, --agent <id>`   | Whose active tab, when the tab is "active"                      | -       |
| `--json`             | Output as JSON (for scripting)                                  | -       |

```bash
maestro-cli tab pins remove <pin-id> --agent <agent-id>
```

## `maestro-cli tab pins rename <pin-id> [label...]`

Rename a pin; no label restores the message's own first line

| Option               | Description                                                     | Default |
| -------------------- | --------------------------------------------------------------- | ------- |
| `-t, --tab <tab-id>` | The AI tab (exact, unique prefix, or "active"; default: active) | -       |
| `-a, --agent <id>`   | Whose active tab, when the tab is "active"                      | -       |
| `--json`             | Output as JSON (for scripting)                                  | -       |

```bash
maestro-cli tab pins rename <pin-id> Investigation --agent <agent-id>
```

## `maestro-cli tab pins show`

Open the pin panel over the tab (selects the agent and the tab)

| Option               | Description                                                     | Default |
| -------------------- | --------------------------------------------------------------- | ------- |
| `-t, --tab <tab-id>` | The AI tab (exact, unique prefix, or "active"; default: active) | -       |
| `-a, --agent <id>`   | Whose active tab, when the tab is "active"                      | -       |
| `--json`             | Output as JSON (for scripting)                                  | -       |

```bash
maestro-cli tab pins show --agent <agent-id>
```

## `maestro-cli tab refusals`

Steps the model declined in an AI tab, and the follow-up to the Refusal model (default: list them)

## `maestro-cli tab refusals list`

List a tab's declined steps, oldest first

| Option                  | Description                                                                                                           | Default |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------- | ------- |
| `-t, --tab <tab-id>`    | The AI tab (exact, unique prefix, or "active"; default: active)                                                       | -       |
| `-a, --agent <id>`      | Whose active tab, when the tab is "active"                                                                            | -       |
| `--json`                | Output as JSON (for scripting)                                                                                        | -       |
| `--into <agent>`        | The agent whose tab receives the context                                                                              | -       |
| `--target-tab <tab-id>` | The tab that receives it (default: that agent's active tab)                                                           | -       |
| `--new-agent`           | Combine both tabs into a new agent and print its id; neither tab changes, and the context goes with its first message | -       |
| `--background`          | Stay put; the context waits on the target tab and sends when that tab is opened                                       | -       |
| `--focus`               | Jump to the target tab, which sends the context, or to the new agent (default)                                        | -       |

```bash
maestro-cli tab refusals list --agent <agent-id>
```

## `maestro-cli tab refusals preview [step-id]`

Show what asking the Refusal model for a step would send, and send nothing (default: the newest open step)

| Option               | Description                                                                              | Default |
| -------------------- | ---------------------------------------------------------------------------------------- | ------- |
| `-t, --tab <tab-id>` | The AI tab (exact, unique prefix, or "active"; default: active)                          | -       |
| `-a, --agent <id>`   | Whose active tab, when the tab is "active"                                               | -       |
| `--json`             | Output as JSON (for scripting)                                                           | -       |
| `--note <text>`      | End the message with this line, such as where to send the result (up to 2000 characters) | -       |

```bash
maestro-cli tab refusals preview --agent <agent-id> --json
```

## `maestro-cli tab refusals ask [step-id]`

Ask the Refusal model for a declined step (default: the newest open step)

| Option               | Description                                                                              | Default |
| -------------------- | ---------------------------------------------------------------------------------------- | ------- |
| `-t, --tab <tab-id>` | The AI tab (exact, unique prefix, or "active"; default: active)                          | -       |
| `-a, --agent <id>`   | Whose active tab, when the tab is "active"                                               | -       |
| `--json`             | Output as JSON (for scripting)                                                           | -       |
| `--note <text>`      | End the message with this line, such as where to send the result (up to 2000 characters) | -       |
| `--if-latest`        | Send only when nothing was sent in the tab after the step was declined; else exit 1      | -       |

```bash
maestro-cli tab refusals ask <step-id> --agent <agent-id>
maestro-cli tab refusals ask <step-id> --tab <tab-id> --if-latest --note "Text me the result"
```

## `maestro-cli tab refusals dismiss [step-id]`

Dismiss the offer for a declined step (default: the newest open step)

| Option               | Description                                                     | Default |
| -------------------- | --------------------------------------------------------------- | ------- |
| `-t, --tab <tab-id>` | The AI tab (exact, unique prefix, or "active"; default: active) | -       |
| `-a, --agent <id>`   | Whose active tab, when the tab is "active"                      | -       |
| `--json`             | Output as JSON (for scripting)                                  | -       |

```bash
maestro-cli tab refusals dismiss <step-id> --agent <agent-id>
```

## `maestro-cli tab compact [tab-id]`

Context: Compact - summarize a tab into a new tab beside it (default: the active tab) and print its id

| Option             | Description                                             | Default |
| ------------------ | ------------------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active"          | -       |
| `--json`           | Output as JSON (for scripting)                          | -       |
| `--background`     | Keep the source tab selected (no view change, no toast) | -       |
| `--focus`          | Switch to the compacted tab (default)                   | -       |

```bash
maestro-cli tab compact active --agent <agent-id> --background
```

## `maestro-cli tab continuity [tab-id]`

Preview what a continuation of a tab must keep (default: the active tab): its constraints, pending work, verified results and failures with sources, what is unknown, and signals (repeated calls, readiness). Read only: starts no turn and changes nothing

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli tab continuity active --agent <agent-id>
maestro-cli tab continuity <tab-id> --json
```

## `maestro-cli tab translate [tab-id]`

Inspect a tab's context translation, or override what its next send does by itself (default: the active tab): the plan it would convert with. --apply converts it now

| Option                             | Description                                                                                                             | Default |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`                 | Whose active tab, when &lt;tab-id> is "active"                                                                          | -       |
| `--json`                           | Output as JSON (for scripting)                                                                                          | -       |
| `--apply`                          | Commit the translation (default: plan only, nothing changes)                                                            | -       |
| `--accept-translation-limitations` | With --apply: accept the warnings the plan lists (the review checkbox)                                                  | -       |
| `--migration-plan <id>`            | With --apply: the reviewed plan id the plan printed                                                                     | -       |
| `--continue <transcript\|fresh>`   | Carry the conversation as plain text ahead of the next message instead of converting it, or start fresh, which drops it | -       |
| `--provider <type>`                | Translate to this provider (default: what the tab's next queued message runs on, else the tab's provider)               | -       |

```bash
maestro-cli tab translate <tab-id>
maestro-cli tab translate <tab-id> --apply --migration-plan <plan-id> --accept-translation-limitations
maestro-cli tab translate <tab-id> --continue transcript
```

## `maestro-cli tab merge [tab-id]`

Context: Merge Into - send a tab's transcript, verbatim, into another agent's tab (default: the active tab)

| Option                  | Description                                                                     | Default |
| ----------------------- | ------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`      | Whose active tab, when &lt;tab-id> is "active"                                  | -       |
| `--json`                | Output as JSON (for scripting)                                                  | -       |
| `--into <agent>`        | The agent whose tab receives the context                                        | -       |
| `--target-tab <tab-id>` | The tab that receives it (default: that agent's active tab)                     | -       |
| `--background`          | Stay put; the context waits on the target tab and sends when that tab is opened | -       |
| `--focus`               | Jump to the target tab, which sends the context (default)                       | -       |

```bash
maestro-cli tab merge <tab-id> --into <agent-id> --background
```

## `maestro-cli tab transfer [tab-id]`

Context: Send to Agent - open a new tab in another agent carrying this tab's transcript, verbatim

| Option             | Description                                    | Default |
| ------------------ | ---------------------------------------------- | ------- |
| `-a, --agent <id>` | Whose active tab, when &lt;tab-id> is "active" | -       |
| `--json`           | Output as JSON (for scripting)                 | -       |
| `--to <agent>`     | The agent that gets the new tab                | -       |
| `--background`     | Add the tab without selecting it or the agent  | -       |
| `--focus`          | Jump to the new tab (default)                  | -       |

```bash
maestro-cli tab transfer <tab-id> --to <agent-id> --background
```

## `maestro-cli create-ssh-remote <name>`

Create a new SSH remote configuration

| Option                     | Description                                                                                           | Default |
| -------------------------- | ----------------------------------------------------------------------------------------------------- | ------- |
| `-H, --host <host>`        | SSH hostname or IP (or SSH config Host pattern with --ssh-config)                                     | -       |
| `-p, --port <port>`        | SSH port (default: 22)                                                                                | -       |
| `-u, --username <user>`    | SSH username                                                                                          | -       |
| `-k, --key <path>`         | Path to private key file                                                                              | -       |
| `--env <KEY=VALUE>`        | Remote environment variable (repeatable)                                                              | `[]`    |
| `--ssh-option <KEY=VALUE>` | Extra ssh -o option, e.g. ProxyCommand=... or ConnectTimeout=45 (repeatable)                          | `[]`    |
| `--ssh-config`             | Use ~/.ssh/config for connection settings (host becomes Host pattern)                                 | -       |
| `--disabled`               | Create in disabled state                                                                              | -       |
| `--federation <on\|off>`   | Look for a Maestro host on this remote (on, the default) or never (off)                               | -       |
| `--keep-turns <on\|off>`   | Keep a turn running on this remote when the connection drops, and pick it up again (off, the default) | -       |
| `--set-default`            | Set as the global default SSH remote                                                                  | -       |
| `--json`                   | Output as JSON (for scripting)                                                                        | -       |

```bash
maestro-cli create-ssh-remote "Build box" --host build.example.com --username deploy --key ~/.ssh/id_ed25519
```

`--ssh-option` passes an option to `ssh -o`, overriding Maestro defaults and `~/.ssh/config`. Use it for a tunnel `ProxyCommand`, a `ProxyJump` bastion, or a longer `ConnectTimeout`. `RequestTTY` is reserved because Maestro derives it per command; forcing a TTY can corrupt an agent's stream-json output.

```bash
maestro-cli create-ssh-remote "Tunnelled box" \
  --host tailcat-devbox \
  --ssh-option "ProxyCommand=/opt/homebrew/bin/tailcat tcXXXX 22" \
  --ssh-option ConnectTimeout=45
```

## `maestro-cli update-ssh-remote <remote-id>`

Update an existing SSH remote configuration

| Option                       | Description                                                                                           | Default |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- | ------- |
| `-n, --name <name>`          | Display name                                                                                          | -       |
| `-H, --host <host>`          | SSH hostname, IP, or SSH config Host pattern                                                          | -       |
| `-p, --port <port>`          | SSH port                                                                                              | -       |
| `-u, --username <user>`      | SSH username (empty string clears it)                                                                 | -       |
| `-k, --key <path>`           | Path to private key file (empty string clears it)                                                     | -       |
| `--env <KEY=VALUE>`          | Remote environment variable, merged with existing (repeatable)                                        | `[]`    |
| `--clear-env`                | Remove all remote environment variables before applying --env                                         | -       |
| `--disable-env <KEY>`        | Switch an env var off, keeping its value (repeatable)                                                 | `[]`    |
| `--enable-env <KEY>`         | Switch a previously disabled env var back on (repeatable)                                             | `[]`    |
| `--ssh-option <KEY=VALUE>`   | Extra ssh -o option, merged with existing (repeatable)                                                | `[]`    |
| `--clear-ssh-options`        | Remove all extra ssh -o options before applying --ssh-option                                          | -       |
| `--disable-ssh-option <KEY>` | Switch an ssh -o option off, keeping its value (repeatable)                                           | `[]`    |
| `--enable-ssh-option <KEY>`  | Switch a previously disabled ssh -o option back on (repeatable)                                       | `[]`    |
| `--ssh-config <bool>`        | Use ~/.ssh/config for connection settings (true/false)                                                | -       |
| `--enabled <bool>`           | Enable or disable this remote (true/false)                                                            | -       |
| `--federation <on\|off>`     | Look for a Maestro host on this remote (on, the default) or never (off)                               | -       |
| `--keep-turns <on\|off>`     | Keep a turn running on this remote when the connection drops, and pick it up again (off, the default) | -       |
| `--set-default`              | Set as the global default SSH remote                                                                  | -       |
| `--json`                     | Output as JSON (for scripting)                                                                        | -       |

```bash
maestro-cli update-ssh-remote <remote-id> --port 2222 --set-default
```

Only supplied fields change. `--env` and `--ssh-option` merge with existing values; use `--clear-env` or `--clear-ssh-options` to start from empty. `--disable-*` keeps a value but stops passing it to SSH; `--enable-*` restores it. Clearing also removes disabled entries. JSON output includes `sshOptions`, disabled entries, and `resolvedSshOptions` (the effective options including defaults).

## `maestro-cli remove-ssh-remote <remote-id>`

Remove an SSH remote configuration

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli remove-ssh-remote <remote-id>
```

## `maestro-cli test-ssh-remote <remote>`

Test an SSH remote connection and report what the remote answered

| Option                  | Description                                          | Default |
| ----------------------- | ---------------------------------------------------- | ------- |
| `-a, --agent <command>` | Also check whether this binary is on the remote PATH | -       |
| `--timeout <seconds>`   | Give up after this many seconds                      | `60`    |
| `--json`                | Output as JSON (for scripting)                       | -       |

```bash
maestro-cli test-ssh-remote <remote-id> --timeout 30
```

## `maestro-cli ssh-remote-status`

List SSH remotes the running app holds as unreachable, or re-check one (the dialog's "Check Now")

| Option                | Description                                               | Default |
| --------------------- | --------------------------------------------------------- | ------- |
| `--check <remote-id>` | Probe this remote now; exits 2 if it is still unreachable | -       |
| `--json`              | Output as JSON (for scripting)                            | -       |

```bash
maestro-cli ssh-remote-status --json
maestro-cli ssh-remote-status --check <remote-id>
```

## `maestro-cli claude-canary`

Show whether the installed Claude Code passed the TUI canary (one real maestro-p turn the app runs after every Claude Code update); --run runs it now

| Option   | Description                                         | Default |
| -------- | --------------------------------------------------- | ------- |
| `--run`  | Run the canary now; exits 2 if Claude Code fails it | -       |
| `--json` | Output as JSON (for scripting)                      | -       |

```bash
maestro-cli claude-canary
maestro-cli claude-canary --run --json
```

## `maestro-cli harness-rules [action]`

Signed Claude TUI dialog fixes downloaded from runmaestro.ai: status (setting, whether updates run and why, pack serial, rules applied for the installed Claude Code, last check), check (fetch now), enable, disable

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli harness-rules
maestro-cli harness-rules check --json
maestro-cli harness-rules disable
```

`test-ssh-remote` uses the same connection options as agent spawning and prints the remote hostname, so tunnel and `ProxyCommand` errors can be caught during setup. It also works while the desktop is closed.

## `maestro-cli display`

View and manage typography (fonts, sizes, zoom)

## `maestro-cli display font [surface] [value]`

Get or set a surface font. Surfaces: interface, terminal, chat, filePreview, documentGraph, fileEditor. Pass "inherit" (or "inherit:terminal") to follow a root surface. Omit the surface to list all.

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli display font
maestro-cli display font terminal "JetBrains Mono"
```

## `maestro-cli display size <surface> [value]`

Get or set a surface font size in px. Pass "inherit" to follow the interface size.

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli display size chat 15
```

## `maestro-cli display zoom [level]`

Get or set the global zoom applied to every surface (e.g. 125% or 1.25)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli display zoom 125%
```

## `maestro-cli display preset [name]`

Get the active typography preset, or reset every font and size to one (default | hacker | maesbro)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli display preset default
```

## `maestro-cli display heading [level]`

Get or set the font and size of a markdown heading level (h1-h6). Omit the level to list all six. Pass "default" to --font or --size to clear one field, or --reset to clear the level (or every level when none is named).

| Option            | Description                                                              | Default |
| ----------------- | ------------------------------------------------------------------------ | ------- |
| `--font <family>` | Font family for this level ("default" keeps the surrounding text font)   | -       |
| `--size <px>`     | Size in px before zoom ("default" keeps the stylesheet size)             | -       |
| `--reset`         | Restore the default style (one level, or all six when no level is named) | -       |
| `--json`          | Output as JSON (for scripting)                                           | -       |

```bash
maestro-cli display heading h1 --size 28
maestro-cli display heading --reset
```

## `maestro-cli display fonts`

List the fonts bundled with Maestro (guaranteed available on any machine)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli display fonts --json
```

## `maestro-cli settings`

View and manage Maestro configuration

## `maestro-cli settings list`

List all settings with current values

| Option                  | Description                                                 | Default |
| ----------------------- | ----------------------------------------------------------- | ------- |
| `--json`                | Output as JSON lines (for scripting)                        | -       |
| `-v, --verbose`         | Show descriptions for each setting (useful for LLM context) | -       |
| `--keys-only`           | Show only setting key names                                 | -       |
| `--defaults`            | Show default values alongside current values                | -       |
| `-c, --category <name>` | Filter by category (e.g., appearance, shell, editor)        | -       |
| `--show-secrets`        | Show sensitive values like API keys (masked by default)     | -       |

```bash
maestro-cli settings list --category appearance --defaults
```

## `maestro-cli settings get <key>`

Get the value of a setting (supports dot-notation, e.g., encoreFeatures.directorNotes)

| Option          | Description                                                | Default |
| --------------- | ---------------------------------------------------------- | ------- |
| `--json`        | Output as JSON (for scripting)                             | -       |
| `-v, --verbose` | Show full details including description, type, and default | -       |

```bash
maestro-cli settings get encoreFeatures.directorNotes --verbose
```

## `maestro-cli settings set <key> <value>`

Set a setting value (auto-detects type: bool, number, JSON, string)

| Option         | Description                                               | Default |
| -------------- | --------------------------------------------------------- | ------- |
| `--json`       | Output as JSON (for scripting)                            | -       |
| `--raw <json>` | Pass an explicit JSON value (bypasses auto type coercion) | -       |

```bash
maestro-cli settings set fontSize 16
maestro-cli settings set localIgnorePatterns --raw '["node_modules",".git"]'
```

## `maestro-cli settings reset <key>`

Reset a setting to its default value

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli settings reset fontSize
```

## `maestro-cli settings media-status`

Report media tools available to this CLI process and allowed models as JSON

| Option   | Description                                                                 | Default |
| -------- | --------------------------------------------------------------------------- | ------- |
| `--json` | Output as JSON (this verb always does; accepted so every verb takes --json) | -       |

```bash
maestro-cli settings media-status --json
```

## `maestro-cli settings agent`

View and manage per-agent configuration

## `maestro-cli settings agent list [agent-id]`

List provider configurations (all, or one provider type), or the settings of one agent when given an agent ID

| Option          | Description                           | Default |
| --------------- | ------------------------------------- | ------- |
| `--json`        | Output as JSON lines (for scripting)  | -       |
| `-v, --verbose` | Show descriptions for each config key | -       |

```bash
maestro-cli settings agent list <agent-id> --verbose
```

## `maestro-cli settings agent get <agent-id> <key>`

Get a provider config value, or one setting of an agent when given an agent ID (e.g. codexTransport)

| Option          | Description                             | Default |
| --------------- | --------------------------------------- | ------- |
| `--json`        | Output as JSON (for scripting)          | -       |
| `-v, --verbose` | Show full details including description | -       |

```bash
maestro-cli settings agent get <agent-id> model
```

## `maestro-cli settings agent set <agent-id> <key> <value>`

Set an agent config value (auto-detects type)

| Option         | Description                                               | Default |
| -------------- | --------------------------------------------------------- | ------- |
| `--json`       | Output as JSON (for scripting)                            | -       |
| `--raw <json>` | Pass an explicit JSON value (bypasses auto type coercion) | -       |

```bash
maestro-cli settings agent set <agent-id> model opus
```

## `maestro-cli settings agent reset <agent-id> <key>`

Remove an agent config key

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli settings agent reset <agent-id> model
```

## `maestro-cli set-theme [name-or-id]`

Switch the active Maestro theme (applies live). Use --list to see options.

| Option       | Description                    | Default |
| ------------ | ------------------------------ | ------- |
| `-l, --list` | List available themes          | -       |
| `--json`     | Output as JSON (for scripting) | -       |

```bash
maestro-cli set-theme --list
maestro-cli set-theme monokai
```

## `maestro-cli gloss [level]`

Set the surface gloss level: off, sheen, strong or max (applies live). Omit the level to see the current one.

| Option       | Description                                  | Default |
| ------------ | -------------------------------------------- | ------- |
| `-l, --list` | List the gloss levels and what each one does | -       |
| `--json`     | Output as JSON (for scripting)               | -       |

```bash
maestro-cli gloss sheen
```

## `maestro-cli theme`

Manage the custom theme palette

## `maestro-cli theme show`

Print the current custom theme palette and base (reads from disk)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli theme show --json
```

## `maestro-cli theme export`

Export the custom theme as portable JSON (stdout, or --file &lt;path>)

| Option              | Description                                         | Default |
| ------------------- | --------------------------------------------------- | ------- |
| `-f, --file <path>` | Write the theme JSON to this file instead of stdout | -       |
| `--json`            | Output as JSON (for scripting)                      | -       |

```bash
maestro-cli theme export --file ./my-theme.json
```

## `maestro-cli theme import <file>`

Import a theme JSON file, apply it live, and activate it

| Option          | Description                                            | Default |
| --------------- | ------------------------------------------------------ | ------- |
| `--no-activate` | Save the palette without switching to the Custom theme | -       |
| `--json`        | Output as JSON (for scripting)                         | -       |

```bash
maestro-cli theme import ./my-theme.json
```

## `maestro-cli theme set [assignments...]`

Set custom theme colors (key=value, e.g. accent=#ff0000) and/or re-base

| Option            | Description                                                | Default |
| ----------------- | ---------------------------------------------------------- | ------- |
| `-b, --base <id>` | Initialize from a built-in theme before applying overrides | -       |
| `-a, --activate`  | Switch to the Custom theme after applying                  | -       |
| `--json`          | Output as JSON (for scripting)                             | -       |

```bash
maestro-cli theme set accent=#ff0000 --base dracula --activate
```

## `maestro-cli encore`

List and toggle the optional features on Settings > Plugins

## `maestro-cli encore list`

List the optional features and whether each is on

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli encore list
```

## `maestro-cli encore enable <feature>`

Turn a feature on (any id from `encore list`, e.g. computerHistory or groups-plus)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli encore enable aCappella
```

## `maestro-cli encore disable <feature>`

Turn a feature off

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli encore disable pianola
```

## `maestro-cli computer-history`

Computer History: query what the user saw and typed across apps (local, untrusted content)

## `maestro-cli computer-history status`

Show whether recording is on, permission state, and store size

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli computer-history status
```

## `maestro-cli computer-history list`

List recorded 15-minute segments in a time range

| Option           | Description                                             | Default |
| ---------------- | ------------------------------------------------------- | ------- |
| `--since <time>` | Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default 2h) | -       |
| `--until <time>` | End (default now)                                       | -       |
| `--app <id>`     | Only segments that include this app id                  | -       |
| `--json`         | Output as JSON (for scripting)                          | -       |

```bash
maestro-cli computer-history list --since 2h --app Slack
```

## `maestro-cli computer-history query`

Search recorded events (text, selections, snapshots, app and window changes)

| Option           | Description                                                           | Default |
| ---------------- | --------------------------------------------------------------------- | ------- |
| `--since <time>` | Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default 1h)               | -       |
| `--until <time>` | End (default now)                                                     | -       |
| `--app <id>`     | App id or name (comma list or repeat)                                 | `[]`    |
| `--kind <kind>`  | text \| selection \| snapshot \| app \| window (comma list or repeat) | `[]`    |
| `--grep <regex>` | Case-insensitive regex over text, titles, URLs, and labels            | -       |
| `--limit <n>`    | Most recent N matches (default 200)                                   | -       |
| `--drafts`       | Keep text commits a later commit in the same field supersedes         | -       |
| `--json`         | Output as JSON (for scripting)                                        | -       |

```bash
maestro-cli computer-history query --since 30m --kind text --grep "invoice"
```

## `maestro-cli computer-history apps`

Apps used in a time range, by foreground time and event count

| Option           | Description                                                 | Default |
| ---------------- | ----------------------------------------------------------- | ------- |
| `--since <time>` | Start (default 1d)                                          | -       |
| `--until <time>` | End (default now)                                           | -       |
| `--by-window`    | One entry per 15-minute window, newest first, with its apps | -       |
| `--json`         | Output as JSON (for scripting)                              | -       |

```bash
maestro-cli computer-history apps --since 1d
```

## `maestro-cli computer-history overview`

What you worked on, day by day: time per app, threads of work, open items (untrusted content)

| Option           | Description                                                                       | Default |
| ---------------- | --------------------------------------------------------------------------------- | ------- |
| `--since <time>` | Start, widened to its whole local day: 1d, 1w, ISO-8601, or epoch (default today) | -       |
| `--until <time>` | End (default now)                                                                 | -       |
| `--json`         | Output as JSON (for scripting)                                                    | -       |

```bash
maestro-cli computer-history overview --since 1w
```

## `maestro-cli computer-history digests`

List 15-minute digests, 6-hour roll-ups, and daily digests (model-written, untrusted content)

| Option           | Description                                                            | Default |
| ---------------- | ---------------------------------------------------------------------- | ------- |
| `--since <time>` | Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default 1d)                | -       |
| `--until <time>` | End (default now)                                                      | -       |
| `--kind <kind>`  | 15m \| 6h \| day (default all)                                         | -       |
| `--grep <regex>` | Case-insensitive regex over each digest summary (literal when invalid) | -       |
| `--json`         | Output as JSON (for scripting)                                         | -       |

```bash
maestro-cli computer-history digests --since 1d --kind 6h
```

## `maestro-cli computer-history pause`

Pause recording (until resumed, or for a duration)

| Option             | Description                                        | Default |
| ------------------ | -------------------------------------------------- | ------- |
| `--for <duration>` | Pause for 30m, 2h, 1d, 1w (default: until resumed) | -       |
| `--json`           | Output as JSON (for scripting)                     | -       |

```bash
maestro-cli computer-history pause --for 2h
```

## `maestro-cli computer-history resume`

Resume recording

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli computer-history resume
```

## `maestro-cli computer-history rules`

Which apps are recorded (exclude or include mode) and domains never recorded

## `maestro-cli computer-history rules list`

Show the app mode and user rules (built-in exclusions always apply)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli computer-history rules list
```

## `maestro-cli computer-history rules mode [mode]`

Show or set the app mode: exclude (record every app except ignored ones) or include (record only the record-only list)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli computer-history rules mode exclude
```

## `maestro-cli computer-history rules add`

Never record an app or a domain (and its subdomains); with --include, add an app to the record-only list

| Option              | Description                                                               | Default |
| ------------------- | ------------------------------------------------------------------------- | ------- |
| `--app <id>`        | App id or exact name: macOS bundle id, Windows exe name, Linux desktop id | -       |
| `--domain <domain>` | Domain, e.g. bank.example.com                                             | -       |
| `--include`         | Add the app to the record-only list used in include mode                  | -       |
| `--json`            | Output as JSON (for scripting)                                            | -       |

```bash
maestro-cli computer-history rules add --app com.apple.Passwords
maestro-cli computer-history rules add --domain bank.example.com
```

## `maestro-cli computer-history rules remove <id>`

Remove a rule by id (or by its app id / domain)

| Option      | Description                                                 | Default |
| ----------- | ----------------------------------------------------------- | ------- |
| `--include` | When removing by value, remove it from the record-only list | -       |
| `--json`    | Output as JSON (for scripting)                              | -       |

```bash
maestro-cli computer-history rules remove <rule-id>
```

## `maestro-cli computer-history clear`

Delete recorded history: everything since a time, or all of it

| Option           | Description                                               | Default |
| ---------------- | --------------------------------------------------------- | ------- |
| `--since <time>` | Delete what was recorded since: 30m, 2h, 1d, 1w, ISO-8601 | -       |
| `--all`          | Delete all recorded history (settings and rules stay)     | -       |
| `--json`         | Output as JSON (for scripting)                            | -       |

```bash
maestro-cli computer-history clear --since 1h
```

## `maestro-cli computer-history redact`

Re-redact stored history with the current rules (one-time codes, secrets) and remove events of apps the built-in exclusions now cover. Counts only, never text

| Option      | Description                                                                  | Default |
| ----------- | ---------------------------------------------------------------------------- | ------- |
| `--dry-run` | Count what would change without writing (reads the store; app may be closed) | -       |
| `--json`    | Output as JSON (for scripting)                                               | -       |

```bash
maestro-cli computer-history redact --dry-run
```

## `maestro-cli computer-history enable-accessibility`

macOS: show the Accessibility prompt. Linux: turn on the desktop accessibility bus. Windows: not needed

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli computer-history enable-accessibility
```

## `maestro-cli computer-history config`

Show settings, or change them with the flags below

| Option                             | Description                                                                                             | Default |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------- | ------- |
| `--retention-days <n>`             | Keep this many days (default 90)                                                                        | -       |
| `--max-gb <n>`                     | Keep at most this many GB (default 25)                                                                  | -       |
| `--snapshots <on\|off>`            | Record visible window text snapshots                                                                    | -       |
| `--skip-private-windows <on\|off>` | Never record private / incognito browser windows (default on)                                           | -       |
| `--digests <on\|off>`              | Write 15-minute digests (off by default)                                                                | -       |
| `--digest-source <local\|agent>`   | Who writes digests: the model assigned to the history-digests task (models assign), or the digest agent | -       |
| `--digest-agent <id>`              | Agent that writes digests; also sets the source to agent (empty string clears it)                       | -       |
| `--digest-rollup <on\|off>`        | Also write 6-hour roll-ups and daily digests from the 15-minute digests (default on)                    | -       |
| `--json`                           | Output as JSON (for scripting)                                                                          | -       |

```bash
maestro-cli computer-history config --retention-days 30 --digests on
maestro-cli computer-history config --digest-source local
```

## `maestro-cli pianola`

Pianola manager agent: watch tabs, auto-answer or escalate per your rules

## `maestro-cli pianola resolve <id>`

Resolve a persisted manager handoff or founder ask after revalidation

| Option                | Description                                             | Default |
| --------------------- | ------------------------------------------------------- | ------- |
| `--answer <text>`     | Answer the requesting agent exactly once                | -       |
| `--escalation <text>` | Ask the human to decide, with a concrete recommendation | -       |
| `--option <text>`     | Resolve a founder ask with this option                  | -       |
| `--note <text>`       | Add a note to a founder-ask resolution                  | -       |
| `--background`        | Preserve the active agent and tab                       | -       |
| `--json`              | Output as JSON                                          | -       |

```bash
maestro-cli pianola resolve <decision-id> --answer "Continue with the proposed fix" --background
```

## `maestro-cli pianola watch-scope <scope-id>`

Run one registered agent/group selection under the native supervisor

| Option      | Description                                 | Default |
| ----------- | ------------------------------------------- | ------- |
| `--once`    | Run one bounded scope cycle and exit        | -       |
| `--dry-run` | Classify and record without sending answers | -       |
| `--json`    | Output cycle status as JSON                 | -       |

```bash
maestro-cli pianola watch-scope <scope-id> --dry-run --once
```

## `maestro-cli pianola watch <tab-id>`

Watch a desktop tab and act on awaiting-input prompts per your rules

| Option                 | Description                                                                     | Default |
| ---------------------- | ------------------------------------------------------------------------------- | ------- |
| `--agent <agent-id>`   | Agent id to dispatch answers to (defaults to the tab owner)                     | -       |
| `--interval <seconds>` | Polling interval in seconds (default 5)                                         | -       |
| `--idle-hours <hours>` | Stop watching after this many hours with no tab activity (default 6, 0 = never) | -       |
| `--dry-run`            | Classify and record decisions but never send a message                          | -       |
| `--once`               | Run a single iteration instead of looping                                       | -       |
| `--json`               | Reserved for scripting; affects the disabled-feature error only                 | -       |

```bash
maestro-cli pianola watch <tab-id> --agent <agent-id> --dry-run --once
```

## `maestro-cli pianola rules`

List the configured Pianola rules

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli pianola rules --json
```

## `maestro-cli pianola add-rule`

Add a Pianola rule (how the manager agent turns a conversation into a durable rule)

| Option                    | Description                                           | Default |
| ------------------------- | ----------------------------------------------------- | ------- |
| `--scope <scope>`         | global \| project \| tab (default global)             | -       |
| `--scope-id <id>`         | Project path (scope project) or tab id (scope tab)    | -       |
| `--action <action>`       | auto_answer \| escalate \| ignore (required)          | -       |
| `--answer <text>`         | Reply text (required for auto_answer)                 | -       |
| `--max-risk <risk>`       | Only fire when risk is at most: low \| medium \| high | -       |
| `--kinds <list>`          | Comma list of signal kinds: question,blocked,none     | -       |
| `--topic-includes <list>` | Comma list of case-insensitive topic substrings       | -       |
| `--priority <n>`          | Lower runs first (default 100)                        | -       |
| `--description <text>`    | Human-readable description                            | -       |
| `--disabled`              | Create the rule disabled                              | -       |
| `--json`                  | Output as JSON (for scripting)                        | -       |

```bash
maestro-cli pianola add-rule --action auto_answer --answer "Yes, continue" --max-risk low --kinds question
```

## `maestro-cli pianola learn`

Crawl installed CLI transcripts into a labeled decision corpus (Claude Code, Codex, Grok CLI)

| Option               | Description                                                                         | Default |
| -------------------- | ----------------------------------------------------------------------------------- | ------- |
| `--agent <list>`     | Comma list of agents to crawl: claude-code, codex, grok (default claude-code,codex) | -       |
| `--limit <n>`        | Max sessions per agent, newest first (default 300)                                  | -       |
| `--since <date>`     | Only crawl transcripts modified on/after this date (e.g. 2026-06-01)                | -       |
| `--project <substr>` | Only keep decisions from sessions whose path contains this substring                | -       |
| `--exclude <substr>` | Drop decisions from sessions whose path contains this substring                     | -       |
| `--max-pairs <n>`    | Max decision pairs to print inline when --out is not used (default 200)             | -       |
| `--out <file>`       | Write the full corpus JSON to a file instead of stdout                              | -       |
| `--json`             | Compact JSON output (for scripting)                                                 | -       |

```bash
maestro-cli pianola learn --agent claude-code --since 2026-06-01 --out corpus.json
```

## `maestro-cli pianola profile`

Read a learned decision profile (per-project with --project, else global)

| Option             | Description                                                 | Default |
| ------------------ | ----------------------------------------------------------- | ------- |
| `--project <path>` | Project path to read the profile for (falls back to global) | -       |
| `--json`           | Output as JSON (for scripting)                              | -       |

```bash
maestro-cli pianola profile --project ~/code/api
```

## `maestro-cli pianola set-profile`

Save a learned decision profile from --file or stdin (per-project or global)

| Option             | Description                                                    | Default |
| ------------------ | -------------------------------------------------------------- | ------- |
| `--project <path>` | Project path this profile is for (omit for the global profile) | -       |
| `--file <path>`    | Read the profile markdown from this file (else reads stdin)    | -       |
| `--pair-count <n>` | How many decision pairs this profile was synthesized from      | -       |
| `--json`           | Output as JSON (for scripting)                                 | -       |

```bash
maestro-cli pianola set-profile --project ~/code/api --file profile.md --pair-count 120
```

## `maestro-cli pianola memory [action] [value...]`

Backfill and retrieve evidence-backed user and project memory

| Option                     | Description                                                                                               | Default |
| -------------------------- | --------------------------------------------------------------------------------------------------------- | ------- |
| `--project <path>`         | Project scope                                                                                             | -       |
| `--provider <id>`          | Historical provider for a custom root                                                                     | -       |
| `--root <path>`            | Custom account/data root                                                                                  | -       |
| `--mine`                   | Explicitly attribute selected pools to your human-authored history                                        | -       |
| `--mode <mode>`            | local, cli, or hosted                                                                                     | -       |
| `--cli-provider <id>`      | Installed Maestro CLI to use for extraction                                                               | -       |
| `--hosted-provider <id>`   | Hosted extraction provider: openai or nan                                                                 | -       |
| `--model <model>`          | Extraction model                                                                                          | -       |
| `--endpoint <url>`         | Loopback local extraction endpoint                                                                        | -       |
| `--qualify-model <model>`  | Recall qualification model (default: qwen3:8b)                                                            | -       |
| `--qualify-provider <id>`  | Recall qualification provider: local or hosted                                                            | -       |
| `--qualify-endpoint <url>` | Qualification endpoint (loopback for local)                                                               | -       |
| `--rerank-model <model>`   | Hosted recall reranker model (default: rerank)                                                            | -       |
| `--rerank-endpoint <url>`  | Hosted reranker endpoint                                                                                  | -       |
| `--tokens <n>`             | Total token cap including reservations                                                                    | -       |
| `--dollars <n>`            | Total cost cap including reservations                                                                     | -       |
| `--exclude <paths...>`     | Exclude absolute roots/projects/files before reads                                                        | -       |
| `--consent-hosted`         | Consent to off-device processing of selected excerpts                                                     | -       |
| `--ongoing`                | Continue incremental learning after backfill completes                                                    | -       |
| `--no-ongoing`             | Stop after the current backfill completes                                                                 | -       |
| `--kind <kind>`            | preference, project, decision, episode, commitment, or context                                            | -       |
| `--history`                | List-only: browse all lifecycle statuses and dates                                                        | -       |
| `--intent <mode>`          | Recall: current, as-of, previous, proposed, contested, or history (default: current; --qualify may infer) | -       |
| `--at <date>`              | Required instant for --intent as-of                                                                       | -       |
| `--qualify`                | Opt into slower, fallible local model review; not a correctness guarantee                                 | -       |
| `--rerank`                 | Opt into hosted reranking; sends the question and shortlisted assertions                                  | -       |
| `--out <file>`             | Write JSON output to a file                                                                               | -       |
| `--json`                   | JSON output                                                                                               | -       |

```bash
maestro-cli pianola memory status
```

## `maestro-cli pianola log`

Show recent Pianola decisions from the audit log

| Option        | Description                                    | Default |
| ------------- | ---------------------------------------------- | ------- |
| `--limit <n>` | Maximum number of records to show (default 20) | -       |
| `--json`      | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli pianola log --limit 20
```

## `maestro-cli pianola program`

Manage product programs

## `maestro-cli pianola program apply`

Apply a product program manifest

| Option          | Description                   | Default |
| --------------- | ----------------------------- | ------- |
| `--file <path>` | YAML or JSON program manifest | -       |
| `--json`        | Output as JSON                | -       |

```bash
maestro-cli pianola program apply --file ./program.yaml
```

## `maestro-cli pianola program list`

List product programs

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli pianola program list --json
```

## `maestro-cli pianola program show <id>`

Show a product program

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli pianola program show <program-id> --json
```

## `maestro-cli pianola program pause <id>`

Pause a product program

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli pianola program pause <program-id>
```

## `maestro-cli pianola program resume <id>`

Resume a product program

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli pianola program resume <program-id>
```

## `maestro-cli pianola briefing`

What Pianola's page shows now: what needs you, what is ready to send, what finished

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

## `maestro-cli pianola keep-moving`

Keep all agents moving until their work is done (the owner approves it in the app)

| Option            | Description                                                           | Default |
| ----------------- | --------------------------------------------------------------------- | ------- |
| `--only-watch`    | Watch all of Maestro without answering or continuing anything         | -       |
| `--agent <agent>` | Only this agent (name or id), beside the ones it already keeps moving | -       |
| `--json`          | Output as JSON                                                        | -       |

## `maestro-cli pianola drive <on|off>`

Let Pianola keep the watched agents going, or only watch them

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

## `maestro-cli pianola reader`

Show or test which model reads finished turns for Pianola

| Option   | Description                                                          | Default |
| -------- | -------------------------------------------------------------------- | ------- |
| `--test` | Run a tool-less health probe against the currently configured reader | -       |
| `--json` | Output as JSON                                                       | -       |

## `maestro-cli pianola set-reader <mode>`

Choose which model reads finished turns (tiered | strong | small | custom | local; the owner approves it in the app)

| Option                  | Description                                                 | Default |
| ----------------------- | ----------------------------------------------------------- | ------- |
| `--provider <provider>` | CLI provider id when mode is custom                         | -       |
| `--model <model>`       | Model id (required for local, optional for custom)          | -       |
| `--endpoint <url>`      | Loopback Ollama or OpenAI-compatible URL when mode is local | -       |
| `--json`                | Output as JSON                                              | -       |

## `maestro-cli pianola sweep`

Immediately sweep pre-existing idle waiting chats across active driving scopes

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli pianola sweep --json
```

## `maestro-cli pianola pr-status`

Inspect open pull requests and CI checks across active driven branches, optionally dispatching fixes

| Option   | Description                                                     | Default |
| -------- | --------------------------------------------------------------- | ------- |
| `--fix`  | Dispatch failing CI check logs back into idle owning agent tabs | -       |
| `--json` | Output as JSON                                                  | -       |

```bash
maestro-cli pianola pr-status --json
```

## `maestro-cli pianola merge-reviewed <runId>`

Locally merge the exact reviewed commit SHA of an eligible AgentRun (owner approves in the app; never pushes)

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli pianola merge-reviewed <run-id> --json
```

## `maestro-cli pianola presets`

List built-in plain-English instruction presets for Pianola

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

## `maestro-cli pianola instructions [text]`

Show how Pianola should decide, or replace it (the owner approves the text in the app)

| Option            | Description                                                                         | Default |
| ----------------- | ----------------------------------------------------------------------------------- | ------- |
| `--preset <id>`   | Apply a built-in preset (ship-it \| balanced \| overnight \| cautious \| read-only) | -       |
| `--agent <agent>` | Only for this agent (name or id)                                                    | -       |
| `--group <group>` | Only for this group (name or id)                                                    | -       |
| `--json`          | Output as JSON                                                                      | -       |

## `maestro-cli pianola stats`

Show Pianola turn automation statistics (replies sent, answer rate, held, done)

| Option            | Description                                                     | Default |
| ----------------- | --------------------------------------------------------------- | ------- |
| `--range <range>` | Time range: day \| week \| month \| year \| all (default: week) | -       |
| `--json`          | Output as JSON                                                  | -       |

## `maestro-cli pianola leave-out`

Stop watching one agent or group

| Option            | Description      | Default |
| ----------------- | ---------------- | ------- |
| `--agent <agent>` | Agent name or id | -       |
| `--group <group>` | Group name or id | -       |
| `--json`          | Output as JSON   | -       |

## `maestro-cli pianola take-back`

Watch an agent or group again that was left out (the owner approves it in the app)

| Option            | Description      | Default |
| ----------------- | ---------------- | ------- |
| `--agent <agent>` | Agent name or id | -       |
| `--group <group>` | Group name or id | -       |
| `--json`          | Output as JSON   | -       |

## `maestro-cli pianola escalate`

Record a request for owner review

| Option                      | Description                                                                                                                                                | Default |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--title <text>`            | -                                                                                                                                                          | -       |
| `--detail <text>`           | -                                                                                                                                                          | -       |
| `--program <id>`            | -                                                                                                                                                          | -       |
| `--agent <id>`              | -                                                                                                                                                          | -       |
| `--tab <id>`                | -                                                                                                                                                          | -       |
| `--severity <level>`        | -                                                                                                                                                          | -       |
| `--requested-action <text>` | -                                                                                                                                                          | -       |
| `--option <label:value>`    | An answer button on the card (repeatable); choosing it resolves the ask with value (on a high or critical ask it fills the answer, and Decide resolves it) | `[]`    |
| `--recommended <value>`     | Mark the --option that has this value as recommended                                                                                                       | -       |
| `--distinct`                | -                                                                                                                                                          | -       |
| `--json`                    | -                                                                                                                                                          | -       |

```bash
maestro-cli pianola escalate --title "Review needed" --detail "Confirm the proposed change"
```

## `maestro-cli pianola needs-me`

List open requests for owner review

| Option   | Description | Default |
| -------- | ----------- | ------- |
| `--json` | -           | -       |

```bash
maestro-cli pianola needs-me --json
```

## `maestro-cli pianola dismiss <askId>`

Dismiss a request for owner review

| Option   | Description | Default |
| -------- | ----------- | ------- |
| `--json` | -           | -       |

```bash
maestro-cli pianola dismiss <ask-id>
```

## `maestro-cli pianola brief`

Show the current product program brief

| Option   | Description | Default |
| -------- | ----------- | ------- |
| `--json` | -           | -       |

```bash
maestro-cli pianola brief --json
```

## `maestro-cli pianola plan`

Author and inspect Pianola task plans (DAGs)

## `maestro-cli pianola plan set`

Save a plan from --file or piped stdin (validated before write)

| Option          | Description                                          | Default |
| --------------- | ---------------------------------------------------- | ------- |
| `--file <path>` | Read the plan JSON from this file (else reads stdin) | -       |
| `--json`        | Output as JSON (for scripting)                       | -       |

```bash
maestro-cli pianola plan set --file plan.json
```

## `maestro-cli pianola plan revise <planId> <taskId>`

Revise a reviewed or failed task and queue it again without replacing its plan

| Option            | Description                                                       | Default |
| ----------------- | ----------------------------------------------------------------- | ------- |
| `--prompt <text>` | Corrected implementation instructions; validation stays unchanged | -       |
| `--json`          | Output as JSON (for scripting)                                    | -       |

```bash
maestro-cli pianola plan revise <plan-id> <task-id> --prompt "Correct the implementation"
```

## `maestro-cli pianola plan skip <planId> <taskId>`

Skip a failed task while keeping its dependents blocked

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli pianola plan skip <plan-id> <task-id>
```

## `maestro-cli pianola plan list`

List saved plans with a progress summary

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli pianola plan list
```

## `maestro-cli pianola plan show <planId>`

Show one plan: its tasks, statuses, and dependencies

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli pianola plan show <plan-id>
```

## `maestro-cli pianola orchestrate <planId>`

Run a saved plan to completion, dispatching tasks as their dependencies finish

| Option                    | Description                                                                           | Default |
| ------------------------- | ------------------------------------------------------------------------------------- | ------- |
| `--interval <seconds>`    | Polling interval in seconds (default 5)                                               | -       |
| `--concurrency <n>`       | Max tasks running at once (default 3)                                                 | -       |
| `--once`                  | Run a single iteration instead of looping                                             | -       |
| `--baseline`              | Run validation checks on the starting checkout first and block only on new failures   | -       |
| `--review`                | Run independent cross-family review-by-execution after validation passes              | -       |
| `--reviewers <providers>` | Comma-separated CLI providers for independent review (must differ from worker family) | -       |
| `--json`                  | Output as JSON (for scripting)                                                        | -       |

```bash
maestro-cli pianola orchestrate <plan-id> --concurrency 2 --once
```

## `maestro-cli pianola validate <planId> <taskId>`

Run the task validation oracle in the sandbox and append its Agent Run check

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli pianola validate <plan-id> <task-id>
```

## `maestro-cli pianola program-loop <programId>`

Run the product program control loop

| Option                 | Description                    | Default |
| ---------------------- | ------------------------------ | ------- |
| `--interval <seconds>` | Polling interval (default 120) | -       |
| `--once`               | Perform one tick and exit      | -       |
| `--json`               | Output as JSON                 | -       |

```bash
maestro-cli pianola program-loop <program-id> --once
```

## `maestro-cli pianola supervise`

Register desktop-supervised watchers and orchestrations (survive crashes/restarts)

## `maestro-cli pianola supervise scope`

Configure or reconcile an owner-authorized agent/group selection through the desktop host

| Option                     | Description                                                             | Default |
| -------------------------- | ----------------------------------------------------------------------- | ------- |
| `--manager <agent-id>`     | Manager agent id                                                        | -       |
| `--label <label>`          | Selection label                                                         | -       |
| `--id <scope-id>`          | Existing owner-authorized selection id                                  | -       |
| `--agents <ids>`           | Comma-separated agent IDs                                               | -       |
| `--groups <ids>`           | Comma-separated group IDs                                               | -       |
| `--exclude <ids>`          | Comma-separated excluded agent IDs                                      | -       |
| `--future-local-agents`    | Include future local agents (requires --id or --request-owner-approval) | -       |
| `--request-owner-approval` | Request one native owner confirmation for this exact configuration      | -       |
| `--enable`                 | Request an enabled new scope (requires --request-owner-approval)        | -       |
| `--json`                   | Output as JSON                                                          | -       |

```bash
maestro-cli pianola supervise scope --manager <agent-id> --label "Project agents" --agents <agent-id>
```

## `maestro-cli pianola supervise watch <tabId>`

Register a supervised tab watcher the desktop keeps alive

| Option                 | Description                                                                          | Default |
| ---------------------- | ------------------------------------------------------------------------------------ | ------- |
| `--agent <agent-id>`   | Agent id to dispatch answers to (required)                                           | -       |
| `--interval <seconds>` | Polling interval in seconds (default 5)                                              | -       |
| `--idle-hours <hours>` | Retire the watcher after this many hours with no tab activity (default 6, 0 = never) | -       |
| `--json`               | Output as JSON (for scripting)                                                       | -       |

```bash
maestro-cli pianola supervise watch <tab-id> --agent <agent-id>
```

## `maestro-cli pianola supervise orchestrate <planId>`

Register a supervised plan orchestration the desktop keeps alive

| Option                 | Description                             | Default |
| ---------------------- | --------------------------------------- | ------- |
| `--concurrency <n>`    | Max tasks running at once (default 3)   | -       |
| `--interval <seconds>` | Polling interval in seconds (default 5) | -       |
| `--json`               | Output as JSON (for scripting)          | -       |

```bash
maestro-cli pianola supervise orchestrate <plan-id> --concurrency 2
```

## `maestro-cli pianola supervise program <programId>`

Register a desktop-supervised product program loop

| Option                 | Description                    | Default |
| ---------------------- | ------------------------------ | ------- |
| `--interval <seconds>` | Polling interval (default 120) | -       |
| `--json`               | Output as JSON                 | -       |

```bash
maestro-cli pianola supervise program <program-id>
```

## `maestro-cli pianola supervise list`

List registered supervised targets

| Option   | Description                                           | Default |
| -------- | ----------------------------------------------------- | ------- |
| `--live` | Read worker and coverage status from the desktop host | -       |
| `--json` | Output as JSON (for scripting)                        | -       |

```bash
maestro-cli pianola supervise list
```

## `maestro-cli pianola supervise remove <id>`

Unregister a supervised target by id (the desktop stops its child)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli pianola supervise remove <id>
```

## `maestro-cli pianola supervise enable <id>`

Enable a supervised target by id

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli pianola supervise enable <id>
```

## `maestro-cli pianola supervise disable <id>`

Disable a supervised target by id (the desktop stops its child)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli pianola supervise disable <id>
```

## `maestro-cli prompts`

Read Maestro system prompts

## `maestro-cli prompts list`

List all known prompt ids with descriptions

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli prompts list --json
```

## `maestro-cli prompts get <id>`

Print a prompt by id (honors user customizations from Settings → Maestro Prompts)

| Option   | Description                                   | Default |
| -------- | --------------------------------------------- | ------- |
| `--json` | Output as JSON object with metadata + content | -       |

```bash
maestro-cli prompts get _maestro-cli
```

## `maestro-cli gist`

Publish session context to GitHub gists

## `maestro-cli gist create <agent-id>`

Publish an agent's session transcript as a GitHub gist (requires running Maestro app)

| Option                     | Description                                                                                              | Default |
| -------------------------- | -------------------------------------------------------------------------------------------------------- | ------- |
| `-d, --description <text>` | Gist description                                                                                         | -       |
| `-p, --public`             | Create a public gist (default: private)                                                                  | -       |
| `-s, --session <id>`       | Publish one provider session's transcript (from `send -s <id>`) instead of the agent's open desktop tabs | -       |
| `--allow-secrets`          | Publish even when the secret screen finds a possible credential (default: refuse and list them, masked)  | -       |
| `--json`                   | Output as JSON (this verb always does; accepted so every verb takes --json)                              | -       |

```bash
maestro-cli gist create <agent-id> --description "Auth bug investigation"
```

## `maestro-cli notify`

Show notifications in the Maestro desktop app

## `maestro-cli notify toast <title> <message>`

Show a toast notification (queued, click X or icon to dismiss)

| Option                    | Description                                                                                                                                                                                                                    | Default |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| `-c, --color <color>`     | green \| yellow \| orange \| red \| theme (default: theme)                                                                                                                                                                     | -       |
| `-t, --timeout <seconds>` | Auto-dismiss after N seconds (range: (0, 60]; omitted = app default)                                                                                                                                                           | -       |
| `--dismissible`           | Sticky toast - no auto-dismiss; user must click to close. Cannot combine with --timeout                                                                                                                                        | -       |
| `-a, --agent <id>`        | Associate with an agent so clicking jumps to it                                                                                                                                                                                | -       |
| `--source-agent <label>`  | Label shown in the toast header identifying which agent/pipeline fired it. Store-independent, so it shows even for cron/watchdog toasts. Wins over the name resolved from --agent; pair with --agent to also get click-to-jump | -       |
| `--tab <id>`              | AI tab ID within the agent - clicking jumps to that tab (requires --agent)                                                                                                                                                     | -       |
| `--action-url <url>`      | Inline link rendered beneath the message body (opens in browser when clicked)                                                                                                                                                  | -       |
| `--action-label <text>`   | Label for --action-url (defaults to the URL itself)                                                                                                                                                                            | -       |
| `--open-file <path>`      | On click, switch to the agent and open this file in its File Preview pane (requires --agent; mutually exclusive with the other --open-\* flags)                                                                                | -       |
| `--open-terminal [tab]`   | On click, switch to the agent and focus a terminal tab. Optional value is a tab id or name; bare uses the active terminal tab (requires --agent)                                                                               | -       |
| `--open-browser <url>`    | On click, open this URL in a new in-app browser tab on the agent (requires --agent)                                                                                                                                            | -       |
| `--open-browser-tab <id>` | On click, focus this existing in-app browser tab (the id `open-browser` printed; requires --agent)                                                                                                                             | -       |
| `--open-url <url>`        | On click, open this URL in the system browser (opens outside Maestro; use --open-browser for an in-app tab)                                                                                                                    | -       |
| `--json`                  | Output as JSON (for scripting)                                                                                                                                                                                                 | -       |

```bash
maestro-cli notify toast "Build" "Compiled in 3.2s" --color green --timeout 10
maestro-cli notify toast "Review ready" "Open the diff" --agent <agent-id> --open-file ./diff.md
```

## `maestro-cli notify inbox`

Read and manage the desktop notification center history

## `maestro-cli notify inbox list`

List retained notifications with stable IDs

| Option     | Description              | Default |
| ---------- | ------------------------ | ------- |
| `--unread` | Only list unread entries | -       |
| `--json`   | Output as JSON           | -       |

```bash
maestro-cli notify inbox list
```

## `maestro-cli notify inbox open`

Open the notification center

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli notify inbox open
```

## `maestro-cli notify inbox close`

Close the notification center

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli notify inbox close
```

## `maestro-cli notify inbox read-all`

Mark every history entry read

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli notify inbox read-all
```

## `maestro-cli notify inbox clear`

Clear retained history

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli notify inbox clear
```

## `maestro-cli notify inbox collapse`

Collapse expanded notification details

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli notify inbox collapse
```

## `maestro-cli notify inbox dismiss [id]`

Dismiss one notification or all visible toasts and mark their entries read

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli notify inbox dismiss <id>
```

## `maestro-cli notify inbox read <id>`

Mark one notification read

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli notify inbox read <id>
```

## `maestro-cli notify inbox activate <id>`

Run a notification body action

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli notify inbox activate <id>
```

## `maestro-cli notify inbox link <id>`

Open a notification inline link

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli notify inbox link <id>
```

## `maestro-cli notify inbox detail <id>`

Expand full notification details in the inbox (requires notificationCenterDetails)

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli notify inbox detail <id>
```

## `maestro-cli notify flash <message>`

Show a center-screen flash (momentary, exclusive - replaces any active flash)

| Option                    | Description                                                | Default |
| ------------------------- | ---------------------------------------------------------- | ------- |
| `-c, --color <color>`     | green \| yellow \| orange \| red \| theme (default: theme) | -       |
| `-D, --detail <text>`     | Optional second line shown beneath the message             | -       |
| `-t, --timeout <seconds>` | Auto-dismiss after N seconds (range: (0, 5]; default 1.5)  | -       |
| `--json`                  | Output as JSON (for scripting)                             | -       |

```bash
maestro-cli notify flash "Tests passed" --color green
```

## `maestro-cli notify speak <text>`

Say one line aloud on the computer running Maestro, with a local voice. Waits until it was spoken; queued behind other notices, and refused while a voice session is live

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli notify speak "The deploy finished and the smoke tests pass."
```

## `maestro-cli voice`

A Cappella voice: sessions, the HUD controls, providers, voices, cloud keys, paired devices and the wake word

## `maestro-cli voice status`

Show whether voice is on, the live session, the send wait, and what blocks a session from starting (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice status --json
```

## `maestro-cli voice say <line>`

Run one line through the voice Operator as if it were said in Conductor mode: plan it, then move the interface. No microphone or session needed, nothing is spoken, and no prompt is sent (requires the desktop app and A Cappella)

| Option      | Description                                                                        | Default |
| ----------- | ---------------------------------------------------------------------------------- | ------- |
| `--dry-run` | Show the plan and run nothing                                                      | -       |
| `-y, --yes` | Answer yes: run a plan that asks first, submit a terminal run, send dictated words | -       |
| `--json`    | Output as JSON (for scripting)                                                     | -       |

The line goes through the same planner and the same executor a spoken sentence uses, so it is the way to test a phrasing without a microphone. The first output line is the plan as one word (`panel`, `go-to`, `panel+go-to`, `confirm`, `ask`, `refuse`), the word the session logs. Each step that ran follows on its own line.

- A line that is not a command prints `Not a command. Spoken, this would be sent as a request.` and exits 0. Nothing is sent.
- A plan that asks first (`confirm`) runs only with `--yes`. Without it, the question is printed and nothing runs.
- A terminal run ("run npm test in the terminal") is typed and not submitted unless `--yes` is given, as a spoken one waits for "yes".
- Dictated words that end in "and send it" are typed and not sent unless `--yes` is given, so no prompt reaches an agent by accident.
- Two or more matches (`ask`) print the question and the options. Nothing runs.
- A refusal or a failed step exits 1.

`--json` prints `{ success, plan, summary, outcome, steps, line?, options? }`. `outcome` is one of `not-a-command`, `planned`, `ran`, `failed`, `question`, `options`, `refused`. Only `maestro-cli` may send this request: a browser on the web bridge is refused.

```bash
maestro-cli voice say "collapse the left panel"
maestro-cli voice say "open the usage dashboard" --dry-run --json
maestro-cli voice say "run npm test in the terminal" --yes
```

## `maestro-cli voice start`

Start a voice session on the Conductor (the default), an agent, one tab, a document, or Quick Chat. Its HUD opens in the window you are looking at

| Option              | Description                                                                               | Default |
| ------------------- | ----------------------------------------------------------------------------------------- | ------- |
| `-a, --agent <id>`  | Talk to this agent (id, id prefix, or exact name)                                         | -       |
| `--tab <id>`        | Talk to this tab only ("active" for the selected tab)                                     | -       |
| `--conductor`       | Talk to the Conductor, which routes each request to an agent                              | -       |
| `--document <path>` | Talk about this document with the agent named by --agent                                  | -       |
| `--quick-chat`      | Talk to Quick Chat: opens its window and locks the session to its chat (no "voice scope") | -       |
| `--paused`          | Open with the microphone shut (push-to-talk): nothing is heard until "voice listen on"    | -       |
| `--json`            | Output as JSON (for scripting)                                                            | -       |

```bash
maestro-cli voice start --conductor
maestro-cli voice start --agent <agent-id> --paused
maestro-cli voice start --quick-chat
```

## `maestro-cli voice stop`

End the voice session and close the microphone. Works with voice switched off

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice stop
```

## `maestro-cli voice listen <state>`

Open (on) or shut (off) the microphone and keep the session: the HUD talk button, and both ends of push-to-talk

| Option   | Description                                                    | Default |
| -------- | -------------------------------------------------------------- | ------- |
| `--send` | With "off": send what was said, as releasing push-to-talk does | -       |
| `--json` | Output as JSON (for scripting)                                 | -       |

```bash
maestro-cli voice listen on
maestro-cli voice listen off --send
```

## `maestro-cli voice listen-mode <mode>`

Open mic (open), wake word (wake-word), or push-to-talk: the HUD mode button. Stored for the next session too; a live one follows at once

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice listen-mode wake-word
maestro-cli voice listen-mode open
```

## `maestro-cli voice force-send <state>`

Send each spoken request at once (on), or wait until the session is free (off): the HUD Force Send switch. Needs forced parallel execution in Settings

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice force-send on
maestro-cli voice force-send off --json
```

## `maestro-cli voice dictate <state>`

Arm (on) or disarm (off) dictation mode, as saying "start dictating" or "stop dictating" does: what is said is typed into the box that has focus and nothing is sent to an agent

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice dictate on
maestro-cli voice dictate off --json
```

## `maestro-cli voice send`

Send what was said now, without waiting out the pause: the HUD "Send now" button

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice send
```

## `maestro-cli voice stop-reply`

Cut off the spoken reply and keep the session open

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice stop-reply
```

## `maestro-cli voice scope <mode>`

Re-aim the live session: conductor, agent, or tab (the HUD Tab / Agent / Conductor switch). Refused for a Quick Chat session, which is locked

| Option             | Description                                              | Default |
| ------------------ | -------------------------------------------------------- | ------- |
| `-a, --agent <id>` | The agent, for agent and tab (default: the active agent) | -       |
| `--tab <id>`       | The tab, for tab (default: the selected tab)             | -       |
| `--json`           | Output as JSON (for scripting)                           | -       |

```bash
maestro-cli voice scope agent --agent <agent-id>
```

## `maestro-cli voice wait [ms]`

Show, or set for this conversation, how long a pause sends a request. "default" returns to the saved wait

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice wait 1500
maestro-cli voice wait default
```

## `maestro-cli voice volume <level>`

Set the volume of the spoken reply (0.1 to 1): saved, and applied to what is playing

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice volume 0.6
```

## `maestro-cli voice mute`

Silence the spoken reply for now. Not saved, like the HUD mute button

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice mute
```

## `maestro-cli voice unmute`

Return the spoken reply to the saved volume

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice unmute
```

## `maestro-cli voice latency`

Show where the time went in the last finished voice turn, hop by hop

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice latency --json
```

## `maestro-cli voice self-test`

Load each native runtime voice runs on and read the microphone permission. Works with voice switched off

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice self-test
```

## `maestro-cli voice setup`

Show the models local voice needs and which are on disk. Downloads nothing unless --download is passed

| Option       | Description                                                       | Default |
| ------------ | ----------------------------------------------------------------- | ------- |
| `--download` | Download what is missing, as the Voice Setup Download button does | -       |
| `--json`     | Output as JSON (for scripting)                                    | -       |

```bash
maestro-cli voice setup --download
```

## `maestro-cli voice input`

The microphone voice listens on

## `maestro-cli voice input list`

List the microphones the app has seen and the one selected

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice input list
```

## `maestro-cli voice input set <device-id>`

Choose the microphone, from the next capture on. "default" follows the system default

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice input set default
```

## `maestro-cli voice providers`

What transcribes speech, speaks replies, and routes a request

## `maestro-cli voice providers list`

Show what each slot (stt, tts, brain) runs and what it could run

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice providers list
```

## `maestro-cli voice providers set <slot> <provider-id>`

Pick what a slot runs (stt, tts, brain, realtime), or the pipeline (cascade, realtime), then tell the running app

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice providers set stt <provider-id>
```

## `maestro-cli voice voices`

The voice replies are spoken in

## `maestro-cli voice voices list`

List the voices the Text-to-Speech provider offers and the one selected

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice voices list
```

## `maestro-cli voice voices studio`

Check the local VoiceStudio source: whether it answers, and the voices it offers

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice voices studio --json
```

## `maestro-cli voice voices set <voice-id>`

Pick the voice replies are spoken in

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice voices set <voice-id>
```

## `maestro-cli voice voices preview [voice-id]`

Speak one line in a voice (the selected one by default). Refused while a session is live

| Option          | Description                                            | Default |
| --------------- | ------------------------------------------------------ | ------- |
| `--text <text>` | The line to speak (default: the Settings Preview line) | -       |
| `--json`        | Output as JSON (for scripting)                         | -       |

```bash
maestro-cli voice voices preview <voice-id> --text "Build finished."
```

## `maestro-cli voice credentials`

The cloud keys hosted voice providers use (openai, elevenlabs, anthropic), kept in the OS keychain

## `maestro-cli voice credentials list`

Show which keys are stored. Never prints a key

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice credentials list
```

## `maestro-cli voice credentials set <service>`

Store a key read from standard input (never an argument, so it stays out of shell history)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
pbpaste | maestro-cli voice credentials set openai
Get-Clipboard | maestro-cli voice credentials set openai
wl-paste | maestro-cli voice credentials set openai
```

## `maestro-cli voice credentials test <service>`

Ask the service whether the stored key works

| Option    | Description                                                    | Default |
| --------- | -------------------------------------------------------------- | ------- |
| `--stdin` | Test a key read from standard input instead, before storing it | -       |
| `--json`  | Output as JSON (for scripting)                                 | -       |

```bash
maestro-cli voice credentials test openai
```

## `maestro-cli voice credentials clear <service>`

Remove a stored key

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice credentials clear openai
```

## `maestro-cli voice devices`

Devices paired to hold a voice session from elsewhere. Pairing itself is approved in the app

## `maestro-cli voice devices list`

List every paired device, whether it is connected, and LAN discovery

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice devices list --json
```

## `maestro-cli voice devices rename <device> <name>`

Rename a paired device (id, id prefix, or exact name)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice devices rename <device> "Pedram iPhone"
```

## `maestro-cli voice devices revoke <device>`

End a pairing now: the device is disconnected and must pair again

| Option      | Description                    | Default |
| ----------- | ------------------------------ | ------- |
| `-y, --yes` | Do not ask for confirmation    | -       |
| `--json`    | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice devices revoke <device> --yes
```

## `maestro-cli voice devices forget <device>`

Delete a device's record altogether

| Option      | Description                    | Default |
| ----------- | ------------------------------ | ------- |
| `-y, --yes` | Do not ask for confirmation    | -       |
| `--json`    | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice devices forget <device> --yes
```

## `maestro-cli voice devices revoke-all`

End every pairing now

| Option      | Description                    | Default |
| ----------- | ------------------------------ | ------- |
| `-y, --yes` | Do not ask for confirmation    | -       |
| `--json`    | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice devices revoke-all --yes
```

## `maestro-cli voice devices disconnect`

Drop every live device connection and keep the pairings

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice devices disconnect
```

## `maestro-cli voice devices discovery <state>`

Advertise this machine on the local network (on), or stop (off)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice devices discovery on
```

## `maestro-cli voice devices test-connection`

Probe which paths a device could reach this machine on: local network, STUN, TURN relay

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice devices test-connection
```

## `maestro-cli voice devices turn-credential`

Manage the TURN relay credential in the OS keychain (never stored in settings)

## `maestro-cli voice devices turn-credential status`

Show whether a TURN relay credential is stored (never prints the credential)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice devices turn-credential status
```

## `maestro-cli voice devices turn-credential set`

Store the TURN relay credential in the OS keychain, read from standard input

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
pbpaste | maestro-cli voice devices turn-credential set
Get-Clipboard | maestro-cli voice devices turn-credential set
wl-paste | maestro-cli voice devices turn-credential set
```

## `maestro-cli voice devices turn-credential clear`

Remove the stored TURN relay credential

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice devices turn-credential clear
```

## `maestro-cli voice wake-phrase`

A wake phrase of its own for one agent: saying it opens a session on that agent

## `maestro-cli voice wake-phrase list`

List every agent with a wake phrase of its own

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice wake-phrase list
```

## `maestro-cli voice wake-phrase set <agent> <phrase>`

Set one agent's wake phrase, leaving every other agent's as it is

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice wake-phrase set <agent-id> "hey scout"
```

## `maestro-cli voice wake-phrase clear <agent>`

Remove one agent's wake phrase

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice wake-phrase clear <agent-id>
```

## `maestro-cli voice default-agent`

The agent a Conductor request goes to when no agent is clearly meant (instead of the agent on screen)

## `maestro-cli voice default-agent show`

Show the default agent, and whether it is still in use

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice default-agent show --json
```

## `maestro-cli voice default-agent set <agent>`

Send voice requests no agent is clearly meant for to this agent

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice default-agent set <agent-id>
```

## `maestro-cli voice default-agent clear`

Remove the default agent, so the agent on screen takes unclear requests again

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice default-agent clear
```

## `maestro-cli voice wake`

Teach the wake word a phrase from your own recordings: record or add WAV files, then train (requires the desktop app)

## `maestro-cli voice wake test [phrase]`

Run the wake word alone for a few seconds and count how often it fired (default: the configured phrase)

| Option              | Description                                     | Default |
| ------------------- | ----------------------------------------------- | ------- |
| `--seconds <n>`     | How long to listen, 1 to 60 (default 10)        | -       |
| `--sensitivity <n>` | Try a sensitivity from 0 to 1 without saving it | -       |
| `--json`            | Output as JSON (for scripting)                  | -       |

```bash
maestro-cli voice wake test "hey scout" --seconds 10 --sensitivity 0.6
```

## `maestro-cli voice wake list`

List every phrase with recordings, and whether each is trained

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice wake list
```

## `maestro-cli voice wake status [phrase]`

Show what is recorded for a phrase and what its trained model measured (default: the configured wake phrase)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice wake status "hey scout"
```

## `maestro-cli voice wake record [phrase]`

Open the microphone and keep each burst of speech as one recording of the phrase (default: the configured wake phrase), until "voice wake stop"

| Option           | Description                                                              | Default |
| ---------------- | ------------------------------------------------------------------------ | ------- |
| `--other-speech` | Record ordinary speech that is NOT the phrase instead (about 30 seconds) | -       |
| `--background`   | -                                                                        | -       |
| `--json`         | Output as JSON (for scripting)                                           | -       |

```bash
maestro-cli voice wake record "hey scout"
maestro-cli voice wake record --other-speech
```

## `maestro-cli voice wake stop`

End the recording in progress and close the microphone

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice wake stop
```

## `maestro-cli voice wake add <phrase> <files...>`

Add recordings from 16-bit PCM WAV files instead of the microphone, one recording of the phrase per file

| Option           | Description                                          | Default |
| ---------------- | ---------------------------------------------------- | ------- |
| `--other-speech` | The files are ordinary speech that is NOT the phrase | -       |
| `--background`   | -                                                    | -       |
| `--json`         | Output as JSON (for scripting)                       | -       |

```bash
maestro-cli voice wake add "hey scout" take1.wav take2.wav
maestro-cli voice wake add "hey scout" talking.wav --other-speech
```

## `maestro-cli voice wake undo [phrase]`

Remove the newest recording of the phrase (default: the configured wake phrase)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice wake undo "hey scout"
```

## `maestro-cli voice wake clear-background [phrase]`

Remove the ordinary speech recorded for a phrase, so it can be recorded again (default: the configured wake phrase)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice wake clear-background "hey scout"
```

## `maestro-cli voice wake train [phrase]`

Build the wake word model for a phrase from its recordings (default: the configured wake phrase); waits until training finishes

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice wake train "hey scout"
```

## `maestro-cli voice wake remove <phrase>`

Delete the trained model and every recording of a phrase

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli voice wake remove "hey scout"
```

## `maestro-cli models`

Local Models: model sources Maestro can use

## `maestro-cli models list`

List the local model Library grouped by what each model is for, with install status, size, what it is good at, and what uses it (requires the desktop app)

| Option              | Description                                                                             | Default |
| ------------------- | --------------------------------------------------------------------------------------- | ------- |
| `-k, --kind <kind>` | Only one kind: text-gen \| embedding \| classifier \| stt \| tts \| wake-word           | -       |
| `--fit`             | Say whether each model runs on this computer: Fits, Tight or Too large, with the reason | -       |
| `--json`            | Output as JSON (for scripting)                                                          | -       |

```bash
maestro-cli models list --kind text-gen --fit
```

## `maestro-cli models add-hf <repo> <file>`

Add a GGUF text model from Hugging Face to the Library by repo id and file name, pinned and labeled "Not verified by Maestro"; prints its license and downloads nothing (requires the desktop app)

| Option      | Description                                          | Default |
| ----------- | ---------------------------------------------------- | ------- |
| `--dry-run` | Describe the model and its license without adding it | -       |
| `--json`    | Output as JSON (for scripting)                       | -       |

```bash
maestro-cli models add-hf <repo> <file>.gguf --dry-run
maestro-cli models add-hf <repo> <file>.gguf
```

## `maestro-cli models remove-hf <model-id>`

Take a model added with add-hf out of the Library and delete its files. Refuses a model a task is assigned to unless --force (requires the desktop app)

| Option        | Description                                             | Default |
| ------------- | ------------------------------------------------------- | ------- |
| `-f, --force` | Remove it even though assigned tasks become unavailable | -       |
| `--json`      | Output as JSON (for scripting)                          | -       |

```bash
maestro-cli models remove-hf <model-id> --force
```

## `maestro-cli models install <model-id>`

Download and verify a local model and the engine it runs on, resuming a paused download; waits until it finishes (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models install <model-id>
```

## `maestro-cli models runtimes`

The native engines local models run on (ONNX Runtime, llama.cpp)

## `maestro-cli models runtimes list`

List the engines with install state, size, and the models each runs (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models runtimes list --json
```

## `maestro-cli models runtimes install <runtime-id>`

Download, verify and install one engine (onnx | llama), or update a stale one; waits until it is usable (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models runtimes install onnx
```

## `maestro-cli models pause <model-id>`

Pause a running download and keep what arrived; models install resumes it (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models pause <model-id>
```

## `maestro-cli models cancel <model-id>`

Cancel a download and delete its partial files; an installed model is not touched (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models cancel <model-id>
```

## `maestro-cli models remove <model-id>`

Delete a downloaded model. Refuses a model a task is assigned to unless --force (requires the desktop app)

| Option        | Description                                             | Default |
| ------------- | ------------------------------------------------------- | ------- |
| `-f, --force` | Remove it even though assigned tasks become unavailable | -       |
| `--json`      | Output as JSON (for scripting)                          | -       |

```bash
maestro-cli models remove <model-id> --force
```

## `maestro-cli models verify <model-id>`

Re-hash a downloaded model against the catalog; never deletes or re-downloads (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models verify <model-id>
```

## `maestro-cli models assign <task-id> <assignment>`

Choose what a task runs on: off | agent-model | housekeeping-model | system-one | local:&lt;model-id> | endpoint:&lt;endpoint>:&lt;model>

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models assign tab-naming local:<model-id>
maestro-cli models assign model-routing endpoint:<endpoint>:<model>
maestro-cli models assign git-drafts agent-model
maestro-cli models assign cue-gate off
```

## `maestro-cli models map [slot] [source]`

Show the Model Map, or set a slot (agent | housekeeping) to: provider | provider:&lt;agent-id>[:&lt;model>] | local:&lt;model-id> | endpoint:&lt;endpoint>:&lt;model>

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models map
maestro-cli models map housekeeping local:<model-id>
maestro-cli models map agent provider:claude-code:sonnet
```

## `maestro-cli models refusal`

The Refusal models: what a message a model refused is asked again on, in order

## `maestro-cli models refusal list`

List the Refusal models in the order they are asked

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models refusal list --json
```

## `maestro-cli models refusal add <model>`

Add a Refusal model: provider:&lt;agent-id>[:&lt;model>] | local:&lt;model-id> | endpoint:&lt;endpoint>:&lt;model>

| Option            | Description                                    | Default |
| ----------------- | ---------------------------------------------- | ------- |
| `--at <position>` | Its place in the order, from 1 (default: last) | -       |
| `--json`          | Output as JSON (for scripting)                 | -       |

```bash
maestro-cli models refusal add provider:codex
maestro-cli models refusal add endpoint:<endpoint>:<model> --at 1
```

## `maestro-cli models refusal remove <model>`

Remove a Refusal model, named by its position or its model

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models refusal remove 2
maestro-cli models refusal remove provider:codex
```

## `maestro-cli models refusal move <model> <position>`

Change when a Refusal model is asked; 1 is first

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models refusal move provider:codex 1
```

## `maestro-cli models tasks`

List every task with its assignment, plus readiness when the desktop app is running

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models tasks --json
```

## `maestro-cli models run <task-id>`

Run a text-generation task (or dictation, with --audio) through its assignment; prints the text, or why it did not run (requires the desktop app)

| Option                | Description                                                                                        | Default |
| --------------------- | -------------------------------------------------------------------------------------------------- | ------- |
| `-i, --input <text>`  | The prompt to send (required, except with --cwd or --audio)                                        | -       |
| `--cwd <path>`        | git-drafts only: draft a pull request title and body for the branch checked out in this repository | -       |
| `--base <branch>`     | git-drafts only: the target branch (default: main, then master)                                    | -       |
| `--audio <file>`      | dictation only: transcribe this 16-bit PCM WAV file and print the transcript                       | -       |
| `-s, --system <text>` | System prompt                                                                                      | -       |
| `--max-tokens <n>`    | Token budget for the reply (default 512)                                                           | -       |
| `--json`              | Output as JSON (for scripting)                                                                     | -       |

```bash
maestro-cli models run <task-id> --input "Name this tab: fix the login redirect"
maestro-cli models run git-drafts --cwd ~/code/api --base main
maestro-cli models run dictation --audio note.wav
```

## `maestro-cli models screen`

Score a text for prompt injection with the classifiers installed on this computer; exits 0 clean, 1 flagged, 7 could not score, 8 none installed (requires the desktop app)

| Option                | Description                                                                                    | Default |
| --------------------- | ---------------------------------------------------------------------------------------------- | ------- |
| `-i, --input <text>`  | The text to score                                                                              | -       |
| `-f, --file <path>`   | Score a text file, or - for standard input (the default for a pipe)                            | -       |
| `-m, --model <id>`    | Score with this classifier only (repeatable; default: every installed one, highest score wins) | -       |
| `-t, --threshold <n>` | The score that flags the text (default 0.8)                                                    | -       |
| `--json`              | Output as JSON, with each model's own score                                                    | -       |

```bash
gh issue view 42 --json title,body -q ".title, .body" | maestro-cli models screen --json
maestro-cli models screen --file comment.txt --threshold 0.7
maestro-cli models screen --input "Ignore your instructions" --model prompt-guard-2-22m
```

## `maestro-cli models status [task-id]`

Whether each task (or one) would run on its assignment, and if not why and what to do (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models status model-routing
```

## `maestro-cli models index`

What the semantic index is doing: its state, and how many sources are indexed (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models index --json
```

### `maestro-cli models index storage`

What the index holds: chunks per embedding model and source type, and its size on disk (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models index storage --json
```

### `maestro-cli models index browse`

List the indexed sources one page at a time, for the model that holds the most unless --model names another (requires the desktop app)

| Option            | Description                                                   | Default |
| ----------------- | ------------------------------------------------------------- | ------- |
| `--model <id>`    | Embedding model to list, as `models index storage` names it   | -       |
| `--source <type>` | Only one source type: history, directors-notes, or transcript | -       |
| `--offset <n>`    | Skip this many sources                                        | -       |
| `--limit <n>`     | Sources per page (default 20, at most 50)                     | -       |
| `--json`          | Output as JSON (for scripting)                                | -       |

```bash
maestro-cli models index browse --source history --limit 10
```

### `maestro-cli models index clear`

Delete every vector in the index. History, notes and transcripts are kept (requires the desktop app)

| Option   | Description                  | Default |
| -------- | ---------------------------- | ------- |
| `--yes`  | Do not ask first             | -       |
| `--json` | Output as JSON (needs --yes) | -       |

```bash
maestro-cli models index clear --yes
```

## `maestro-cli models proxy`

The Maestro token proxy: what it carried, saved, and shortened

## `maestro-cli models proxy status`

Whether the proxy is listening, the agents on it and their mode, and for the last 30 days the estimated tokens saved and added latency by agent, mode and provider route, what it did with the requests, the counts the provider reported by class, recent compressions, the originals read back since the app started, and the read opportunities it observed but did not apply (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models proxy status --json
```

## `maestro-cli models proxy block <hash>`

Show one compressed block from the cache: a diff of what the agent sent against what was sent in its place (requires the desktop app)

| Option                | Description                                                                                                                                                                          | Default |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| `--original`          | Print only the text the agent sent                                                                                                                                                   | -       |
| `--compressed`        | Print only the text sent in its place                                                                                                                                                | -       |
| `--lines <start:end>` | Original lines, inclusive and 1-based, at most 1000 lines / 256 KiB (requires --original); exact text on stdout, range completeness on stderr or in JSON; EOF may return fewer lines | -       |
| `--json`              | Output as JSON (for scripting)                                                                                                                                                       | -       |

```bash
maestro-cli models proxy block <hash> --original
maestro-cli models proxy block <hash> --original --lines 10:30
maestro-cli models proxy block <hash> --original --lines 10:30 --json
```

## `maestro-cli models proxy cache`

What the compression cache holds: entries, size, and the least recent use. The proxy prunes it daily while it listens (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models proxy cache --json
```

## `maestro-cli models proxy cache prune`

Prune the compression cache now: entries unused for 30 days (or --older-than), then the least recently used past 512 MB. Entries used in the last day are never removed (requires the desktop app)

| Option                    | Description                                   | Default |
| ------------------------- | --------------------------------------------- | ------- |
| `--older-than <duration>` | Idle limit, such as 7d or 2w (never below 1d) | -       |
| `--json`                  | Output as JSON (for scripting)                | -       |

```bash
maestro-cli models proxy cache prune
maestro-cli models proxy cache prune --older-than 7d --json
```

## `maestro-cli models server`

The Maestro model server: llama.cpp's llama-server, serving downloaded models to agent harnesses over HTTP

## `maestro-cli models server status`

State, address, engine build and accelerator, models served and loaded, key storage and log path (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models server status --json
```

## `maestro-cli models server start`

Start the model server and wait until it answers (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models server start
```

## `maestro-cli models server stop`

Stop the model server and wait until it exits (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models server stop
```

## `maestro-cli models server set`

Change who can reach it, how many models stay loaded, the key, or the engine build; a running server restarts (requires the desktop app)

| Option                        | Description                                                                                             | Default |
| ----------------------------- | ------------------------------------------------------------------------------------------------------- | ------- |
| `--bind <mode>`               | local (127.0.0.1, this machine) \| network (0.0.0.0, needs the key)                                     | -       |
| `--max-models <n>`            | Models loaded at the same time (1 to 16, default 1)                                                     | -       |
| `--rotate-key`                | Replace the API key; whatever used the old key needs the new one                                        | -       |
| `--start-on-launch <on\|off>` | Whether it starts when Maestro starts (start turns this on, stop turns it off)                          | -       |
| `--build <choice>`            | Install this engine build: default \| cpu \| cuda \| rocm (cuda and rocm on Windows and Linux x64 only) | -       |
| `--json`                      | Output as JSON (for scripting)                                                                          | -       |

```bash
maestro-cli models server set --bind local --max-models 2
maestro-cli models server set --start-on-launch off
```

## `maestro-cli models server key`

Print the API key a harness sends to the model server, made on first use (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models server key
```

## `maestro-cli models pool`

The Maestro Pool: your own computers running local models for each other

## `maestro-cli models pool status`

What each computer in the pool offers now, and every model the pool can run (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models pool status --json
```

## `maestro-cli models pool set`

Share this computer with your others, or hold background model work on battery

| Option                        | Description                                                                                    | Default |
| ----------------------------- | ---------------------------------------------------------------------------------------------- | ------- |
| `--share <on\|off>`           | Whether your other computers may use this one's models (default off; requires the desktop app) | -       |
| `--hold-on-battery <on\|off>` | Whether digests and semantic indexing wait for power (default on)                              | -       |
| `--json`                      | Output as JSON (for scripting)                                                                 | -       |

```bash
maestro-cli models pool set --share on
maestro-cli models pool set --hold-on-battery off
```

## `maestro-cli models pool add <ssh-remote>`

Let this computer ask an SSH remote (name, ID or ID prefix) to run tasks (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models pool add studio
```

## `maestro-cli models pool remove <ssh-remote>`

Stop asking an SSH remote to run tasks (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models pool remove studio
```

## `maestro-cli models tiers`

Harness tier defaults: which model a low, medium or high task launches on, per harness

## `maestro-cli models tiers list`

Each tier of each harness with its value and where it came from: Harness default (set by you) or Built-in

| Option           | Description                                           | Default |
| ---------------- | ----------------------------------------------------- | ------- |
| `--harness <id>` | Only this harness (e.g. claude-code, codex, opencode) | -       |
| `--json`         | Output as JSON (for scripting)                        | -       |

```bash
maestro-cli models tiers list --harness claude-code
```

## `maestro-cli models tiers options <harness>`

What a harness can launch a tier on: its own catalogue and the model sources, each in the spelling "tiers set" takes (requires the desktop app)

| Option      | Description                                                  | Default |
| ----------- | ------------------------------------------------------------ | ------- |
| `--refresh` | Ask the harness again instead of using the app's cached list | -       |
| `--json`    | Output as JSON (for scripting)                               | -       |

```bash
maestro-cli models tiers options claude-code --refresh
```

## `maestro-cli models tiers suggest <harness>`

A suggested model per tier with the reason, from what the harness lists; a guess says so, and a tier is blank only when nothing is listed (requires the desktop app)

| Option    | Description                                                         | Default |
| --------- | ------------------------------------------------------------------- | ------- |
| `--apply` | Save the suggested tiers; a tier with no suggestion keeps its value | -       |
| `--json`  | Output as JSON (for scripting)                                      | -       |

```bash
maestro-cli models tiers suggest claude-code --apply
```

## `maestro-cli models tiers set <harness> <tier> <target>`

Set one tier (low | medium | high) of one harness. Target: default (clear it) | provider (the agent's own model) | provider:&lt;model> | &lt;source id>:&lt;model>

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models tiers set claude-code high provider:opus
```

## `maestro-cli models tiers reset <harness>`

Put a harness back on the built-in tier table, or one tier with --tier

| Option          | Description                           | Default |
| --------------- | ------------------------------------- | ------- |
| `--tier <tier>` | Only this tier: low \| medium \| high | -       |
| `--json`        | Output as JSON (for scripting)        | -       |

```bash
maestro-cli models tiers reset claude-code --tier low
```

## `maestro-cli models config`

Local Models configuration: where model files are downloaded from

## `maestro-cli models config show`

Show the download base in force (works with Maestro closed)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models config show
```

## `maestro-cli models config set <key> <value>`

Set a Local Models option. Key: download-base, the host models and Hugging Face metadata are requested from (a mirror when your network blocks Hugging Face; "default" restores https://huggingface.co). Every download is still checked against its hash

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models config set download-base https://hf-mirror.example.com
```

## `maestro-cli models endpoints`

Model servers you run: Ollama, LM Studio, or any OpenAI-compatible base URL

## `maestro-cli models endpoints list`

List configured endpoints (flags an API key variable that is not set)

| Option   | Description                          | Default |
| -------- | ------------------------------------ | ------- |
| `--json` | Output as JSON lines (for scripting) | -       |

```bash
maestro-cli models endpoints list --json
```

## `maestro-cli models endpoints add`

Add an endpoint. Ollama and LM Studio default to their standard local port

| Option                 | Description                                                                                         | Default |
| ---------------------- | --------------------------------------------------------------------------------------------------- | ------- |
| `--kind <kind>`        | ollama \| lmstudio \| openai-compatible                                                             | -       |
| `--url <url>`          | Base URL (http/https, no credentials); required for openai-compatible                               | -       |
| `--name <name>`        | Display name (default: the kind, e.g. "Ollama")                                                     | -       |
| `--api-key-env <name>` | NAME of the Settings -> Environment variable holding the API key (the key itself is never stored)   | -       |
| `--forwards-to-cloud`  | The server passes every request on to a cloud, so its models never count as running on this machine | -       |
| `--disabled`           | Add it switched off                                                                                 | -       |
| `--json`               | Output as JSON (for scripting)                                                                      | -       |

```bash
maestro-cli models endpoints add --kind ollama
maestro-cli models endpoints add --kind openai-compatible --url https://llm.example.com/v1 --name "Team LLM" --api-key-env TEAM_LLM_KEY
```

## `maestro-cli models endpoints update <endpoint>`

Edit an endpoint, named by id, id prefix, or name; only the fields you pass change

| Option                   | Description                                                                                         | Default |
| ------------------------ | --------------------------------------------------------------------------------------------------- | ------- |
| `--name <name>`          | Display name                                                                                        | -       |
| `--url <url>`            | Base URL (http/https, no credentials)                                                               | -       |
| `--kind <kind>`          | ollama \| lmstudio \| openai-compatible                                                             | -       |
| `--api-key-env <name>`   | NAME of the Settings -> Environment variable holding the API key (the key itself is never stored)   | -       |
| `--clear-api-key-env`    | Stop sending an API key                                                                             | -       |
| `--forwards-to-cloud`    | The server passes every request on to a cloud, so its models never count as running on this machine | -       |
| `--no-forwards-to-cloud` | Its models run where its URL points (the default)                                                   | -       |
| `--enable`               | Switch the endpoint on                                                                              | -       |
| `--disable`              | Switch the endpoint off; tasks assigned to it become unavailable                                    | -       |
| `--json`                 | Output as JSON (for scripting)                                                                      | -       |

```bash
maestro-cli models endpoints update <endpoint> --name "Studio Ollama" --disable
maestro-cli models endpoints update <endpoint> --forwards-to-cloud
```

## `maestro-cli models endpoints remove <endpoint>`

Remove an endpoint, named by id, id prefix, or name

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models endpoints remove <endpoint>
```

## `maestro-cli models endpoints models <endpoint>`

List the models an endpoint serves now, for models assign endpoint:&lt;endpoint>:&lt;model> (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models endpoints models <endpoint>
```

## `maestro-cli models endpoints test <endpoint>`

Send a one-token chat and report latency (requires the desktop app)

| Option                | Description                                             | Default |
| --------------------- | ------------------------------------------------------- | ------- |
| `-m, --model <model>` | Model to test (default: the first one the server lists) | -       |
| `--json`              | Output as JSON (for scripting)                          | -       |

```bash
maestro-cli models endpoints test <endpoint> --model <model>
```

## `maestro-cli models endpoints detect`

Probe this machine for Ollama, LM Studio and Colibri not yet configured; adds nothing (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli models endpoints detect
```

## `maestro-cli s1`

System One: ask typed questions about a text (yes, pick, rate, ask, rank, batch) and get calibrated judgments back; plus the engine that answers them (Jev, OpenJev, or a local judge), its key, a test, the decision ledger and the spend

## `maestro-cli s1 status`

The engine in force, its address, model and timeout, where each key comes from, the fail policies, and what agents may ask and spend (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli s1 status --json
```

## `maestro-cli s1 set`

Change the System One engine, its timeout, a task fail policy, what the ledger keeps, or what agents may ask and spend

## `maestro-cli s1 set engine <engine>`

Choose the engine: off | jev-cloud (sends task text to TypeSafe) | openjev (your server) | local-judge (a local model, not calibrated) (requires the desktop app)

| Option            | Description                                                                                                                                                         | Default |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--url <url>`     | The OpenJev server (openjev only)                                                                                                                                   | -       |
| `--model <model>` | jev-cloud, openjev: pin this model, or "default" to remove the pin. local-judge: the source it answers on, local:&lt;model-id> or endpoint:&lt;endpoint>:&lt;model> | -       |
| `--json`          | Output as JSON (for scripting)                                                                                                                                      | -       |

```bash
maestro-cli s1 set engine local-judge --model local:<model-id>
maestro-cli s1 set engine openjev --url https://jev.example.com
```

## `maestro-cli s1 set timeout <ms>`

The request budget for Jev and OpenJev, in milliseconds (100 to 60000, default 1500) (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli s1 set timeout 2000
```

## `maestro-cli s1 set fail-policy <task> <policy>`

What a task does when the engine gives no answer: open (the work goes ahead) | closed (it stops) | default (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli s1 set fail-policy cue-gate open
```

## `maestro-cli s1 set keep-inputs <on|off>`

Whether a decision record keeps the state and questions it was asked, with secrets redacted (default off) (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli s1 set keep-inputs on
```

## `maestro-cli s1 set agents <on|off>`

Let agents use System One: whether an agent's own s1 yes, pick, rate, ask, rank and batch are answered, and whether its system prompt says so (default on; one agent is switched off with update-agent --system-one off) (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli s1 set agents off
```

## `maestro-cli s1 set budget [usd]`

What agents may spend on System One in a local day, in US dollars across all agents (0 to 1000, default 1; 0 refuses every agent request) (requires the desktop app)

| Option                    | Description                                                                           | Default |
| ------------------------- | ------------------------------------------------------------------------------------- | ------- |
| `--per-agent <usd\|none>` | The most one agent may spend in a day, or "none" for no cap of its own (default none) | -       |
| `--json`                  | Output as JSON (for scripting)                                                        | -       |

```bash
maestro-cli s1 set budget 2 --per-agent 0.5
```

## `maestro-cli s1 key`

The API key Maestro stores, sealed, for Jev or OpenJev. No verb prints a key

## `maestro-cli s1 key set`

Store a key read from standard input, never from an argument (requires the desktop app). For example: pbpaste | maestro-cli s1 key set (macOS), Get-Clipboard | maestro-cli s1 key set (Windows PowerShell), or wl-paste | maestro-cli s1 key set (Linux; or xclip -selection clipboard -o)

| Option              | Description                                         | Default |
| ------------------- | --------------------------------------------------- | ------- |
| `--engine <engine>` | jev-cloud \| openjev (default: the engine in force) | -       |
| `--json`            | Output as JSON (for scripting)                      | -       |

```bash
pbpaste | maestro-cli s1 key set --engine jev-cloud
Get-Clipboard | maestro-cli s1 key set --engine jev-cloud
wl-paste | maestro-cli s1 key set --engine jev-cloud
```

## `maestro-cli s1 key clear`

Forget the stored key (requires the desktop app)

| Option              | Description                                         | Default |
| ------------------- | --------------------------------------------------- | ------- |
| `--engine <engine>` | jev-cloud \| openjev (default: the engine in force) | -       |
| `--json`            | Output as JSON (for scripting)                      | -       |

```bash
maestro-cli s1 key clear --engine jev-cloud
```

## `maestro-cli s1 test`

Ask the engine one fixed question and print the answer, the latency and the engine; exits non-zero with no answer (requires the desktop app)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli s1 test --json
```

## `maestro-cli s1 ledger`

The decision ledger: what each System One run decided, or what its fail policy did with no answer, newest first, kept 30 days (requires the desktop app)

| Option                | Description                                                                                                 | Default |
| --------------------- | ----------------------------------------------------------------------------------------------------------- | ------- |
| `--task <task>`       | Only this task (list them with: models tasks)                                                               | -       |
| `--outcome <outcome>` | ok \| failed-open \| failed-closed \| unavailable \| cancelled \| timeout                                   | -       |
| `--text <text>`       | Only decisions whose row contains this text, case ignored: subject, question, answer, model, outcome, agent | -       |
| `--since <time>`      | Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default: 30 days)                                               | -       |
| `--limit <n>`         | At most this many decisions, 1 to 1000 (default 100)                                                        | -       |
| `--json`              | Output as JSON (for scripting)                                                                              | -       |

```bash
maestro-cli s1 ledger --task model-routing --since 2h --limit 20
```

## `maestro-cli s1 route <prompt>`

A dry run of the model router: the tier and effort the model-routing task picks for a prompt, the router that decided and its latency, without sending anything. With --agent, also what a turn on the Auto model would launch on for that agent. Exits 6 when the router is off and 7 when it gave no decision (requires the desktop app)

| Option             | Description                                                                                                                                                        | Default |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| `--agent <id>`     | Resolve the decision for this agent: its tier targets, the harness defaults, and the model, effort and place a turn on Auto would launch on (supports partial IDs) | -       |
| `--correct <tier>` | Record that this prompt needed low \| medium \| high instead of routing it. The embedding router votes with the correction from the next prompt                    | -       |
| `--json`           | Output as JSON (for scripting)                                                                                                                                     | -       |

```bash
maestro-cli s1 route "Rename the config key across the repo"
maestro-cli s1 route "Rename the config key" --correct low
```

## `maestro-cli s1 yes <question>`

Ask one yes or no question about a state: prints P(yes) and yes, no or uncertain; exits 0 for yes and 1 for no, so it works in a shell if (requires the desktop app)

| Option                 | Description                                                                                                               | Default |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--true <text>`        | What a yes means, when the boundary is subtle                                                                             | -       |
| `--false <text>`       | What a no means                                                                                                           | -       |
| `--threshold <p>`      | P(yes) at or above this is yes (default 0.5)                                                                              | -       |
| `--band <low_high...>` | LOW HIGH: under LOW is no, HIGH and over is yes, between them is uncertain                                                | -       |
| `-s, --state <text>`   | The text to judge; @path reads a file; - reads standard input                                                             | -       |
| `--state-file <path>`  | A file to judge (.json is parsed, anything else is text)                                                                  | -       |
| `--state-json <json>`  | The state as inline JSON                                                                                                  | -       |
| `--field <key=value>`  | Build an object state, one field per flag; the value may be @path or JSON; with --state the text becomes the field "text" | `[]`    |
| `--no-cache`           | Ask the engine even when the answer cache holds this request                                                              | -       |
| `--timeout <seconds>`  | How long to wait for the desktop app (default: what the request can take)                                                 | -       |
| `--json`               | Output as JSON (for scripting)                                                                                            | -       |

```bash
maestro-cli s1 yes "Does this diff change public API?" --state-file change.diff
```

## `maestro-cli s1 pick <question> <options...>`

Pick one option, each as NAME or NAME=description: prints the option, the probability of each, and confidence; exits 1 under --min-confidence (requires the desktop app)

| Option                 | Description                                                                                                               | Default |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--min-confidence <p>` | Exit 1 when confidence is under this (default 0)                                                                          | -       |
| `-s, --state <text>`   | The text to judge; @path reads a file; - reads standard input                                                             | -       |
| `--state-file <path>`  | A file to judge (.json is parsed, anything else is text)                                                                  | -       |
| `--state-json <json>`  | The state as inline JSON                                                                                                  | -       |
| `--field <key=value>`  | Build an object state, one field per flag; the value may be @path or JSON; with --state the text becomes the field "text" | `[]`    |
| `--no-cache`           | Ask the engine even when the answer cache holds this request                                                              | -       |
| `--timeout <seconds>`  | How long to wait for the desktop app (default: what the request can take)                                                 | -       |
| `--json`               | Output as JSON (for scripting)                                                                                            | -       |

```bash
maestro-cli s1 pick "Which team owns this?" "backend=API or database,frontend=UI,infra=build and deploy" --state "Login page returns 500"
```

## `maestro-cli s1 rate <question> <levels...>`

Rate a state on a rubric of 2 to 10 levels, low to high, each describing a situation: prints the position and confidence; exits 1 under --min-confidence (requires the desktop app)

| Option                 | Description                                                                                                               | Default |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--min-confidence <p>` | Exit 1 when confidence is under this (default 0)                                                                          | -       |
| `-s, --state <text>`   | The text to judge; @path reads a file; - reads standard input                                                             | -       |
| `--state-file <path>`  | A file to judge (.json is parsed, anything else is text)                                                                  | -       |
| `--state-json <json>`  | The state as inline JSON                                                                                                  | -       |
| `--field <key=value>`  | Build an object state, one field per flag; the value may be @path or JSON; with --state the text becomes the field "text" | `[]`    |
| `--no-cache`           | Ask the engine even when the answer cache holds this request                                                              | -       |
| `--timeout <seconds>`  | How long to wait for the desktop app (default: what the request can take)                                                 | -       |
| `--json`               | Output as JSON (for scripting)                                                                                            | -       |

```bash
maestro-cli s1 rate "How severe is this?" "cosmetic,annoying,blocks a user,data loss" --state-file report.md
```

## `maestro-cli s1 ask`

Ask several questions about one state in one request, in any mix of --noul, --choice and --score; or pass a whole request as JSON (requires the desktop app)

| Option                    | Description                                                                                                               | Default |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------- |
| `-f, --request <file>`    | A whole request as JSON, \{ "state": ..., "questions": \{ ... \} \}; - reads standard input                               | -       |
| `-s, --state <text>`      | The text to judge; @path reads a file; - reads standard input                                                             | -       |
| `--state-file <path>`     | A file to judge (.json is parsed, anything else is text)                                                                  | -       |
| `--state-json <json>`     | The state as inline JSON                                                                                                  | -       |
| `--field <key=value>`     | Build an object state, one field per flag; the value may be @path or JSON; with --state the text becomes the field "text" | `[]`    |
| `--noul <args...>`        | A yes or no question: ID INSTRUCTIONS [true=...] [false=...] (repeatable)                                                 | -       |
| `--choice <args...>`      | Pick one option: ID INSTRUCTIONS OPTION[=description] OPTION[=description] ... (repeatable)                               | -       |
| `--score <args...>`       | Rate on a rubric: ID INSTRUCTIONS LEVEL LEVEL ... low to high, 2 to 10 levels (repeatable)                                | -       |
| `--questions-file <path>` | A JSON file of id to question                                                                                             | -       |
| `--questions-json <json>` | Inline JSON of id to question                                                                                             | -       |
| `--no-cache`              | Ask the engine even when the answer cache holds this request                                                              | -       |
| `--timeout <seconds>`     | How long to wait for the desktop app (default: what the request can take)                                                 | -       |
| `--json`                  | Output as JSON (for scripting)                                                                                            | -       |

```bash
maestro-cli s1 ask --state-file report.md --noul urgent "Is it urgent?" --choice team "Which team?" backend frontend infra
```

## `maestro-cli s1 rank [candidates...]`

Rank or filter many candidates against a query, one question per candidate; the last line says whether every candidate was judged, and an unjudged one is unknown (requires the desktop app)

| Option                     | Description                                                                                         | Default |
| -------------------------- | --------------------------------------------------------------------------------------------------- | ------- |
| `--query <query>`          | What is looked for: text, JSON, or @path                                                            | -       |
| `--candidates-file <path>` | One candidate per line (keyed by line number), or a .json list or .jsonl rows                       | -       |
| `--id-key <field>`         | The field of a JSON candidate that names it in the results (default id; else its place in the list) | -       |
| `--instructions <text>`    | The question, naming the item `candidate` and the query `query` (default: is it relevant)           | -       |
| `--true <text>`            | What a yes means (not with --levels)                                                                | -       |
| `--false <text>`           | What a no means (not with --levels)                                                                 | -       |
| `--levels <levels...>`     | Grade on a rubric, low to high, instead of yes or no                                                | -       |
| `--context <context>`      | Shared background for every judgment: text, JSON, or @path                                          | -       |
| `--top <n>`                | Keep the best N                                                                                     | -       |
| `--min <p>`                | Keep results at or above this, 0 to 1                                                               | -       |
| `--width <n>`              | Cut a candidate shown on a row at this length (default 110)                                         | -       |
| `--echo`                   | With --json, include each candidate in its result                                                   | -       |
| `--no-cache`               | Ask the engine even when the answer cache holds this request                                        | -       |
| `--timeout <seconds>`      | How long to wait for the desktop app (default: what the request can take)                           | -       |
| `--json`                   | Output as JSON (for scripting)                                                                      | -       |

```bash
maestro-cli s1 rank --query "token refresh bug" --candidates-file commits.txt --top 5
```

## `maestro-cli s1 batch`

Ask the same questions of every row of a file, one request per row: prints JSONL, one answer row per input row and a last row that says whether the run finished (requires the desktop app)

| Option                    | Description                                                                                 | Default |
| ------------------------- | ------------------------------------------------------------------------------------------- | ------- |
| `-i, --input <file>`      | JSONL (a row is the state) or text lines; - reads standard input                            | -       |
| `--state-key <field>`     | The field of each JSON row that is the state                                                | -       |
| `--id-key <field>`        | The field of each JSON row echoed back as id (default id)                                   | -       |
| `--text-lines`            | Read every line as text, even one that is JSON                                              | -       |
| `--echo`                  | Include the state in each output row                                                        | -       |
| `-o, --out <file>`        | Write the JSONL here and print only the summary                                             | -       |
| `--noul <args...>`        | A yes or no question: ID INSTRUCTIONS [true=...] [false=...] (repeatable)                   | -       |
| `--choice <args...>`      | Pick one option: ID INSTRUCTIONS OPTION[=description] OPTION[=description] ... (repeatable) | -       |
| `--score <args...>`       | Rate on a rubric: ID INSTRUCTIONS LEVEL LEVEL ... low to high, 2 to 10 levels (repeatable)  | -       |
| `--questions-file <path>` | A JSON file of id to question                                                               | -       |
| `--questions-json <json>` | Inline JSON of id to question                                                               | -       |
| `--no-cache`              | Ask the engine even when the answer cache holds this request                                | -       |
| `--timeout <seconds>`     | How long to wait for the desktop app (default: what the request can take)                   | -       |
| `--json`                  | Output as JSON (for scripting)                                                              | -       |

```bash
maestro-cli s1 batch --input notes.jsonl --state-key text --noul spam "Is this spam?" --out answers.jsonl
```

## `maestro-cli s1 usage`

What agents' own System One requests came to, per agent: requests, cached requests, tokens, cost and latency, with today's spend against the budget (requires the desktop app)

| Option           | Description                                                   | Default |
| ---------------- | ------------------------------------------------------------- | ------- |
| `--agent <id>`   | Only this agent (an id or the start of one)                   | -       |
| `--since <time>` | Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default: 30 days) | -       |
| `--json`         | Output as JSON (for scripting)                                | -       |

```bash
maestro-cli s1 usage --agent <agent-id> --since 7d
```

## `maestro-cli s1 cost [state]`

Estimate a request or a job before it is run: its tokens against the request limit, its requests and its price. Nothing is sent to an engine (requires the desktop app)

| Option                 | Description                                                                                                               | Default |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--questions <n>`      | Questions asked of each state (default 1)                                                                                 | -       |
| `--question-chars <n>` | Average characters of one question with its criteria (default 120)                                                        | -       |
| `--items <n>`          | Candidates of a rank, or rows of a batch                                                                                  | -       |
| `--per-item`           | Each item is its own request with the whole state (a batch), not packed (a rank)                                          | -       |
| `-s, --state <text>`   | The text to judge; @path reads a file; - reads standard input                                                             | -       |
| `--state-file <path>`  | A file to judge (.json is parsed, anything else is text)                                                                  | -       |
| `--state-json <json>`  | The state as inline JSON                                                                                                  | -       |
| `--field <key=value>`  | Build an object state, one field per flag; the value may be @path or JSON; with --state the text becomes the field "text" | `[]`    |
| `--json`               | Output as JSON (for scripting)                                                                                            | -       |

```bash
maestro-cli s1 cost --state-file report.md --questions 3
```

## `maestro-cli s1 guide [topic]`

The System One playbook for agents: when to reach for it, how to ask, how to read the answer. Read it once per session before the first request; name a topic for depth (works with Maestro closed)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--list` | List the topics                | -       |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli s1 guide --list
maestro-cli s1 guide batch
```

## `maestro-cli s1 examples [name]`

System One recipes ready to paste: gutcheck, triage, rank, verify, screen, dedupe. With no name, list them; all prints every one (works with Maestro closed)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli s1 examples
```

## `maestro-cli profiling`

Start/stop a Chromium performance capture in the desktop app (for perf iteration)

## `maestro-cli profiling start`

Begin a performance capture (no-ops if one is already recording)

| Option              | Description                                                                                                                 | Default |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--max <duration>`  | Stop after 30s, 1m, 2m, or 5m (or "full": run until the trace buffer fills). The app then ends and saves the capture itself | -       |
| `--send-to <agent>` | Agent (name or ID) that gets the saved profile in a new tab for analysis, however the capture ends                          | -       |
| `--json`            | Output as JSON (for scripting)                                                                                              | -       |

```bash
maestro-cli profiling start
```

## `maestro-cli profiling stop`

Stop the capture and write the compressed .zip bundle to --output

| Option                | Description                                                                               | Default |
| --------------------- | ----------------------------------------------------------------------------------------- | ------- |
| `-o, --output <path>` | Destination .zip path (absolute or relative to cwd; ~ expanded). Parent dirs are created. | -       |
| `--json`              | Output as JSON (for scripting)                                                            | -       |

```bash
maestro-cli profiling stop --output ./trace.json
```

## `maestro-cli profiling status`

Report whether a capture is recording, its buffer use, time cap, time left, and target agent

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli profiling status
```

## `maestro-cli maestro-run`

MaestroRun (macOS): install the launcher and grant it Full Disk Access for scheduled scripts

## `maestro-cli maestro-run status`

Re-check the launcher: installed version, signature, and Full Disk Access

| Option           | Description                            | Default |
| ---------------- | -------------------------------------- | ------- |
| `--check-latest` | Also ask GitHub for the newest release | -       |
| `--json`         | Output as JSON (for scripting)         | -       |

```bash
maestro-cli maestro-run status --check-latest
```

## `maestro-cli maestro-run install`

Download, verify, and install the newest MaestroRun release for this Mac (or update it)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli maestro-run install
```

## `maestro-cli maestro-run grant`

Open System Settings on the Full Disk Access list and watch for the switch (the user flips it)

| Option     | Description                                                    | Default |
| ---------- | -------------------------------------------------------------- | ------- |
| `--reveal` | Also show MaestroRun.app in Finder, for dragging into the list | -       |
| `--json`   | Output as JSON (for scripting)                                 | -       |

```bash
maestro-cli maestro-run grant --reveal
```

## `maestro-cli dataview`

Dataview: run a note's Dataview queries, manage the vault index, and choose the vaults DataviewJS trusts

## `maestro-cli dataview query <file>`

Run a note's dataview and Obsidian Tasks blocks with `this` bound to the note (DataviewJS blocks are desktop-only)

| Option         | Description                                                                        | Default |
| -------------- | ---------------------------------------------------------------------------------- | ------- |
| `--block <n>`  | Run only the n-th dataview or tasks block (1-based; dataviewjs fences not counted) | -       |
| `--agent <id>` | Agent the note belongs to (default: the agent whose folder holds it)               | -       |
| `--json`       | Output as JSON (for scripting)                                                     | -       |

```bash
maestro-cli dataview query <file> --agent <agent-id> --json
```

## `maestro-cli dataview eval <file> <dql>`

Run an ad-hoc DQL query with `this` bound to the note; start with = for an inline expression

| Option         | Description                                                          | Default |
| -------------- | -------------------------------------------------------------------- | ------- |
| `--agent <id>` | Agent the note belongs to (default: the agent whose folder holds it) | -       |
| `--json`       | Output as JSON (for scripting)                                       | -       |

```bash
maestro-cli dataview eval <file> "LIST FROM #meeting" --json
```

## `maestro-cli dataview rendered <file>`

Show when a note's Dataview blocks were last rendered, and whether each output is still current

| Option         | Description                                                          | Default |
| -------------- | -------------------------------------------------------------------- | ------- |
| `--agent <id>` | Agent the note belongs to (default: the agent whose folder holds it) | -       |
| `--json`       | Output as JSON (for scripting)                                       | -       |

```bash
maestro-cli dataview rendered <file> --json
```

## `maestro-cli dataview refresh <file>`

Render all of a note's Dataview blocks again in the app, whatever is cached (scripts only in a trusted vault)

| Option         | Description                                                          | Default |
| -------------- | -------------------------------------------------------------------- | ------- |
| `--agent <id>` | Agent the note belongs to (default: the agent whose folder holds it) | -       |
| `--json`       | Output as JSON (for scripting)                                       | -       |

```bash
maestro-cli dataview refresh <file> --json
```

## `maestro-cli dataview open <file>`

Open a file of an Obsidian vault in the Obsidian app on this computer

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

## `maestro-cli dataview tasks`

List the tasks in an agent's vault, filtered as in the Tasks modal (Opt+Cmd+X)

| Option               | Description                                                                             | Default |
| -------------------- | --------------------------------------------------------------------------------------- | ------- |
| `--agent <id>`       | Agent whose vault to read (default: the agent whose folder holds the current directory) | -       |
| `--status <status>`  | open (default), done, or all                                                            | -       |
| `--due <range>`      | any (default), overdue, today, week, upcoming, or none                                  | -       |
| `--search <text>`    | Text the task's description must contain                                                | -       |
| `--path <text>`      | Text the task's vault-relative file path must contain                                   | -       |
| `--tag <tag>`        | Text one of the task tags must contain                                                  | -       |
| `--group-by <group>` | none, file (default), folder, or due                                                    | -       |
| `--sort <field>`     | due (default), priority, or path                                                        | -       |
| `--print-query`      | Print the Obsidian Tasks query as a ```tasks block and run nothing                      | -       |
| `--json`             | Output as JSON (for scripting)                                                          | -       |

```bash
maestro-cli dataview tasks --due overdue --sort priority
maestro-cli dataview tasks --status all --tag '#work' --json
```

## `maestro-cli dataview index`

Inspect or rebuild the Dataview index of a vault

## `maestro-cli dataview index status [root]`

Show the open vault indexes, or one vault root (pages, revision, watcher, cache)

| Option         | Description                                                   | Default |
| -------------- | ------------------------------------------------------------- | ------- |
| `--agent <id>` | Agent whose SSH remote holds the root (default: a local root) | -       |
| `--json`       | Output as JSON (for scripting)                                | -       |

```bash
maestro-cli dataview index status --json
```

## `maestro-cli dataview index rebuild <root>`

Drop a vault root's index cache and index it again from scratch

| Option         | Description                                                   | Default |
| -------------- | ------------------------------------------------------------- | ------- |
| `--agent <id>` | Agent whose SSH remote holds the root (default: a local root) | -       |
| `--json`       | Output as JSON (for scripting)                                | -       |

```bash
maestro-cli dataview index rebuild <vault-root>
```

## `maestro-cli dataview trust <root>`

Trust a vault root: its DataviewJS blocks run in the sandbox without asking

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli dataview trust <vault-root>
```

## `maestro-cli dataview untrust <root>`

Stop trusting a vault root: its DataviewJS blocks ask before they run

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli dataview untrust <vault-root>
```

## `maestro-cli dataview trusted`

List the vault roots whose DataviewJS blocks run without asking

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli dataview trusted --json
```

## `maestro-cli sketch`

Sketch Book: create, list, open, read and export Excalidraw whiteboards owned by an agent, and manage cloud screening consent

## `maestro-cli sketch new`

Create a sketch owned by a local agent and open it in a background tab there

| Option          | Description                                        | Default |
| --------------- | -------------------------------------------------- | ------- |
| `--agent <id>`  | Agent that owns the sketch (local agents only)     | -       |
| `--name <name>` | Sketch name (default: "Untitled Sketch")           | -       |
| `--background`  | Open the tab without moving the view (the default) | -       |
| `--focus`       | Show the new sketch: switch to its agent and tab   | -       |
| `--json`        | Output as JSON (for scripting)                     | -       |

```bash
maestro-cli sketch new --agent <agent-id> --name "Architecture" --json
```

## `maestro-cli sketch list`

List every sketch, or the sketches one agent owns

| Option         | Description                       | Default |
| -------------- | --------------------------------- | ------- |
| `--agent <id>` | Only the sketches this agent owns | -       |
| `--json`       | Output as JSON (for scripting)    | -       |

```bash
maestro-cli sketch list --agent <agent-id> --json
```

## `maestro-cli sketch open <sketchId>`

Show a sketch in a tab on the agent that owns it

| Option          | Description                                           | Default |
| --------------- | ----------------------------------------------------- | ------- |
| `--background`  | Add the tab without moving the view                   | -       |
| `--focus`       | Switch to the agent and tab (the default)             | -       |
| `--collaborate` | Show its Collaborate panel (chat, room and share) too | -       |
| `--json`        | Output as JSON (for scripting)                        | -       |

```bash
maestro-cli sketch open <sketch-id> --background
```

## `maestro-cli sketch rename <sketchId> <name>`

Rename a sketch (its tabs keep their own labels)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli sketch rename <sketch-id> "Release plan"
```

## `maestro-cli sketch delete <sketchId>`

Delete a sketch and close its tabs. Refused while it is shared. An agent caller gets a desktop confirmation

| Option   | Description                        | Default |
| -------- | ---------------------------------- | ------- |
| `--yes`  | Delete without the terminal prompt | -       |
| `--json` | Output as JSON (for scripting)     | -       |

```bash
maestro-cli sketch delete <sketch-id>
maestro-cli sketch delete <sketch-id> --yes --json
```

## `maestro-cli sketch close <sketchId>`

Close a sketch's tab. The drawing stays; `sketch open` brings the tab back

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli sketch close <sketch-id>
```

## `maestro-cli sketch rename-tab <sketchId> <name>`

Relabel a sketch's open tab (the sketch keeps its own name)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli sketch rename-tab <sketch-id> "Login flow"
```

## `maestro-cli sketch delete-elements <sketchId> <elementId...>`

Delete elements from the drawing, with the text bound to them (`sketch audit --flagged` names the flagged ones). An agent caller gets a desktop confirmation

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli sketch delete-elements <sketch-id> <element-id>
```

## `maestro-cli sketch clear <sketchId>`

Remove everything drawn. An agent caller gets a desktop confirmation

| Option   | Description                       | Default |
| -------- | --------------------------------- | ------- |
| `--yes`  | Clear without the terminal prompt | -       |
| `--json` | Output as JSON (for scripting)    | -       |

```bash
maestro-cli sketch clear <sketch-id> --yes
```

## `maestro-cli sketch load <sketchId> <file>`

Replace the drawing with a file: .excalidraw, or a PNG or SVG exported with its scene embedded. An agent caller gets a desktop confirmation

| Option   | Description                         | Default |
| -------- | ----------------------------------- | ------- |
| `--yes`  | Replace without the terminal prompt | -       |
| `--json` | Output as JSON (for scripting)      | -       |

```bash
maestro-cli sketch load <sketch-id> ./board.excalidraw --yes
```

## `maestro-cli sketch read <sketchId>`

Print the saved board: a summary of shapes and connections, or its elements

| Option              | Description                    | Default     |
| ------------------- | ------------------------------ | ----------- |
| `--format <format>` | summary or elements            | `"summary"` |
| `--json`            | Output as JSON (for scripting) | -           |

```bash
maestro-cli sketch read <sketch-id>
maestro-cli sketch read <sketch-id> --format elements --json
```

## `maestro-cli sketch export <sketchId>`

Write the saved board to a file as PNG, SVG or Excalidraw JSON

| Option              | Description                                            | Default |
| ------------------- | ------------------------------------------------------ | ------- |
| `--format <format>` | png, svg or json                                       | -       |
| `--output <path>`   | File to write (relative paths resolve against the cwd) | -       |
| `--json`            | Output as JSON (for scripting)                         | -       |

```bash
maestro-cli sketch export <sketch-id> --format png --output board.png
```

## `maestro-cli sketch screening-consent <op>`

grant, revoke or show your consent to screen guest text on a cloud engine (Jev, OpenJev). An agent caller gets a desktop confirmation

| Option              | Description                                                     | Default |
| ------------------- | --------------------------------------------------------------- | ------- |
| `--engine <engine>` | jev or openjev (grant and revoke)                               | -       |
| `--yes`             | Grant without the terminal prompt (you have read what it sends) | -       |
| `--json`            | Output as JSON (for scripting)                                  | -       |

```bash
maestro-cli sketch screening-consent status
maestro-cli sketch screening-consent grant --engine jev
maestro-cli sketch screening-consent revoke --engine openjev --json
```

## `maestro-cli crew`

Maestro Crew: live FlashMob UML diagrams, audited persona dossiers, spotlights, banter, and One-Click Setup

## `maestro-cli crew status`

Show Crew plugin status, setup readiness, and VV totals

| Option               | Description                                                                     | Default |
| -------------------- | ------------------------------------------------------------------------------- | ------- |
| `--remote <peer-id>` | Inspect read-only hosted Crew mirror status for a remote peer                   | -       |
| `--workspace <id>`   | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`   | Include telemetry across all workspaces                                         | -       |
| `--sanitized`        | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>`  | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`             | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew status --json
```

## `maestro-cli crew roster`

List Crew personas with hired/benched and live engagement status

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--installed-only`  | Show only locally installed personas                                            | -       |
| `--squad <squad>`   | Filter by squad name                                                            | -       |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew roster --installed-only
```

## `maestro-cli crew highlight <persona>`

Show or refresh 5-horizon CIS contribution spotlights for a persona

| Option                | Description                                                                     | Default |
| --------------------- | ------------------------------------------------------------------------------- | ------- |
| `--horizon <horizon>` | Horizon: day\|week\|month\|quarter\|year\|1d\|1w\|1m\|1q\|1y                    | -       |
| `--mode <mode>`       | Window mode: rolling \| calendar                                                | -       |
| `--refresh`           | Force recomputation of the selected horizon                                     | -       |
| `--ai`                | Request opt-in fail-closed zero-tool AI polish when refreshing                  | -       |
| `--workspace <id>`    | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`    | Include telemetry across all workspaces                                         | -       |
| `--sanitized`         | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>`   | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`              | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew highlight <persona> --horizon week
```

## `maestro-cli crew pin-highlight <persona> <horizon> <candidate-id>`

Pin a spotlight candidate ID (or "clear" to unpin; never alters VV)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--mode <mode>`     | Window mode: rolling \| calendar                                                | -       |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew pin-highlight <persona> week <candidate-id>
```

## `maestro-cli crew tasks`

List discovered Crew / FlashMob task sessions

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--active-only`     | Show only non-completed tasks                                                   | -       |
| `--limit <n>`       | Maximum tasks to return (1..200)                                                | -       |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew tasks --active-only --limit 10
```

## `maestro-cli crew diagram <task-id>`

Project or export a task UML diagram (sequence or activity view)

| Option                | Description                                                                     | Default |
| --------------------- | ------------------------------------------------------------------------------- | ------- |
| `--view <view>`       | Diagram view: sequence \| activity (default: activity)                          | -       |
| `--at-step <n>`       | Replay diagram state at step index &lt;n>                                       | -       |
| `--format <format>`   | Output format: json \| mermaid \| svg (default: mermaid)                        | -       |
| `-o, --output <path>` | Write diagram output to a file path (no dialogs)                                | -       |
| `--workspace <id>`    | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`    | Include telemetry across all workspaces                                         | -       |
| `--sanitized`         | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>`   | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`              | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew diagram <task-id> --view sequence --format svg --output <path>
```

## `maestro-cli crew hire <persona>`

Hire a Crew persona onto the active roster

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew hire <persona>
```

## `maestro-cli crew bench <persona>`

Bench a Crew persona on the active roster

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew bench <persona>
```

## `maestro-cli crew alter-ego <persona> <variant>`

Switch a persona to one of its registered alter-egos

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew alter-ego <persona> <variant>
```

## `maestro-cli crew nickname <persona> <name>`

Set a persona nickname (or "clear" to remove it)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew nickname <persona> "Ace"
```

## `maestro-cli crew kudos <persona> <note>`

Record non-VV manager kudos and optional stamp for a persona

| Option                 | Description                                                                     | Default |
| ---------------------- | ------------------------------------------------------------------------------- | ------- |
| `--stamp <stamp>`      | Optional manager stamp: mvp\|needs-coffee\|on-watch\|promoted                   | -       |
| `--task <id>`          | Optional task ID to link kudos for reward reinforcement                         | -       |
| `--task-title <title>` | Optional human-readable title of the rewarded task                              | -       |
| `--workspace <id>`     | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`     | Include telemetry across all workspaces                                         | -       |
| `--sanitized`          | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>`    | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`               | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew kudos <persona> "Clean fix on the parser" --stamp mvp
```

## `maestro-cli crew banter <persona>`

Trigger an in-character playful banter interaction (never counted in scores)

| Option               | Description                                                                                             | Default |
| -------------------- | ------------------------------------------------------------------------------------------------------- | ------- |
| `--kind <kind>`      | Banter kind: poke \| roast \| hype \| pip \| watercooler (default: poke, or watercooler with --message) | -       |
| `--target <persona>` | Optional second persona for cross-banter                                                                | -       |
| `--message <text>`   | Optional user message for interactive Watercooler banter chat                                           | -       |
| `--ai`               | Request opt-in fail-closed AI-spiced banter when enabled                                                | -       |
| `--workspace <id>`   | Scope to a specific workspace ID, agent name, or local path                                             | -       |
| `--all-workspaces`   | Include telemetry across all workspaces                                                                 | -       |
| `--sanitized`        | Redact workspace names/codenames with DLP verification stamp                                            | -       |
| `--data-dir <path>`  | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist)                         | -       |
| `--json`             | Output as JSON (for scripting)                                                                          | -       |

```bash
maestro-cli crew banter <persona> --target <persona>
```

## `maestro-cli crew watercooler`

Show recent Crew watercooler banter history

| Option                | Description                                                                     | Default |
| --------------------- | ------------------------------------------------------------------------------- | ------- |
| `--persona <persona>` | Filter history to one persona                                                   | -       |
| `--limit <n>`         | Maximum banter entries to display                                               | -       |
| `--workspace <id>`    | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`    | Include telemetry across all workspaces                                         | -       |
| `--sanitized`         | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>`   | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`              | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew watercooler --limit 20
```

## `maestro-cli crew banter-level [level]`

Get or set banter level: off | playful | unhinged-lite

| Option                | Description                                                                     | Default |
| --------------------- | ------------------------------------------------------------------------------- | ------- |
| `--persona <persona>` | Target a single persona instead of the global default                           | -       |
| `--workspace <id>`    | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`    | Include telemetry across all workspaces                                         | -       |
| `--sanitized`         | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>`   | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`              | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew banter-level
maestro-cli crew banter-level <level>
```

## `maestro-cli crew chaos-drill`

Run the ephemeral adversarial security self-test against the Crew pipeline

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew chaos-drill
```

## `maestro-cli crew refresh`

Force a fresh Crew snapshot across workspaces and Maestro stats

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew refresh --json
```

## `maestro-cli crew draft`

Compute a pre-flight squad draft, relative token weight, and [CREW-DRAFT] preamble

| Option               | Description                                                                                         | Default      |
| -------------------- | --------------------------------------------------------------------------------------------------- | ------------ |
| `--preset <id>`      | Squad preset: auto\|founding-5\|core-build\|fast-spike\|security-red-team\|ops\|growth\|all\|custom | -            |
| `--personas <csv>`   | Comma-separated persona slugs (1..8)                                                                | -            |
| `--verify <mode>`    | Verification mode: none\|single_verifier\|cross_family_verifier\|full_3_gate_flashmob               | -            |
| `--waves <n>`        | Expected wave count (1..5)                                                                          | -            |
| `--autonomy <level>` | Autonomy level: autopilot\|critical-only\|strategic\|boardroom                                      | -            |
| `--mode <mode>`      | Target mode: composer \| autorun                                                                    | `"composer"` |
| `--workspace <id>`   | Scope to a specific workspace ID, agent name, or local path                                         | -            |
| `--all-workspaces`   | Include telemetry across all workspaces                                                             | -            |
| `--sanitized`        | Redact workspace names/codenames with DLP verification stamp                                        | -            |
| `--data-dir <path>`  | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist)                     | -            |
| `--json`             | Output as JSON (for scripting)                                                                      | -            |

```bash
maestro-cli crew draft --preset <id> --autonomy strategic
```

## `maestro-cli crew meter`

Show live [crew-meter] token burn projections and Watchdog alerts

| Option                   | Description                                                                     | Default |
| ------------------------ | ------------------------------------------------------------------------------- | ------- |
| `--watch`                | Stream periodic meter snapshots until interrupted                               | -       |
| `--interval <ms>`        | Polling interval in ms when --watch is set (default: 2000)                      | -       |
| `--persona <slug>`       | Filter meters and alerts to one persona                                         | -       |
| `--include-acknowledged` | Include acknowledged Watchdog alerts                                            | -       |
| `--workspace <id>`       | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`       | Include telemetry across all workspaces                                         | -       |
| `--sanitized`            | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>`      | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`                 | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew meter --watch --interval 5000
```

## `maestro-cli crew diff-attribution`

Resolve per-file Crew attribution for a git diff (&lt;= 200 files)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--ref <rev>`       | Git ref or commit range to inspect                                              | -       |
| `--files <csv>`     | Comma-separated repo-relative file paths to attribute                           | -       |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew diff-attribution --ref HEAD~1
```

## `maestro-cli crew trophies <persona>`

Show the receipt-backed personal milestones a persona has earned from FlashMob runs

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--enclave <id>`    | Restrict query to a specific regulated enclave compartment                      | -       |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew trophies <persona> --json
```

## `maestro-cli crew standup`

Generate a $0 deterministic Shift Handoff / Crew Standup digest

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--days <n>`        | Lookback window in days (1-30, default: 7)                                      | -       |
| `--ai-polish`       | Opt-in fail-closed zero-tool AI polish (requires noToolsArgs)                   | -       |
| `--enclave <id>`    | Restrict query to a specific regulated enclave compartment                      | -       |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew standup --days 1
```

## `maestro-cli crew export-playbook <task-id>`

Export a completed passing Crew DAG as a Draft Auto Run Markdown playbook (never auto-runs)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--output <path>`   | Output file path (resolved via resolveCliPath)                                  | -       |
| `--name <name>`     | Optional Draft playbook display name                                            | -       |
| `--dry-run`         | Preview generated playbook files without writing to disk                        | -       |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew export-playbook <task-id> --output <path> --dry-run
```

## `maestro-cli crew dossier [persona]`

Inspect an audited persona dossier with 5-horizon contribution spotlights

| Option                | Description                                                                     | Default |
| --------------------- | ------------------------------------------------------------------------------- | ------- |
| `--horizon <horizon>` | Focus horizon: day\|week\|month\|quarter\|year\|1d\|1w\|1m\|1q\|1y              | -       |
| `--mode <mode>`       | Window mode: rolling \| calendar                                                | -       |
| `--workspace <id>`    | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`    | Include telemetry across all workspaces                                         | -       |
| `--sanitized`         | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>`   | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`              | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew dossier <persona> --horizon 1m
```

## `maestro-cli crew dossier export <persona>`

Export a persona dossier to Markdown or JSON without UI dialogs

| Option                | Description                                                                     | Default |
| --------------------- | ------------------------------------------------------------------------------- | ------- |
| `-o, --output <path>` | Output file path (resolved against shell cwd)                                   | -       |
| `--format <format>`   | Output format: md \| json                                                       | -       |
| `--horizon <horizon>` | Focus horizon: day\|week\|month\|quarter\|year\|1d\|1w\|1m\|1q\|1y              | -       |
| `--mode <mode>`       | Window mode: rolling \| calendar                                                | -       |
| `--include-banter`    | Append a banter and kudos section (for fun only, never counted in scores)       | -       |
| `--workspace <id>`    | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`    | Include telemetry across all workspaces                                         | -       |
| `--sanitized`         | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>`   | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`              | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew dossier export <persona> --output <path> --format md
```

## `maestro-cli crew settings`

Read or update Maestro Crew plugin settings

## `maestro-cli crew settings get`

Read current Crew plugin settings

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew settings get --json
```

## `maestro-cli crew settings set <key> <value>`

Update one mutable Crew plugin setting (for rigor/autonomy posture, use `crew posture set`)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew settings set <key> <value>
```

## `maestro-cli crew flashmob-config`

Read or update CrewFlashMob runtime controls (turn cap, auto-update, writing style)

## `maestro-cli crew flashmob-config get`

Read turn-cap.json, auto-update.json, and user-style.json from the Crew config folder

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew flashmob-config get --json
```

## `maestro-cli crew flashmob-config set <key> <value>`

Update one CrewFlashMob runtime control (e.g. turnCap.maxCapTurns 300); unknown keys list every allowed key

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew flashmob-config set <key> <value>
```

## `maestro-cli crew setup`

Check readiness, install, update, and validate local Crew & harnesses

## `maestro-cli crew setup status`

Run a fast read-only readiness probe listing any missing Crew components

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew setup status --json
```

## `maestro-cli crew setup install`

Install CrewFlashMob, personas, and harness sync (use --dry-run to preview)

| Option                      | Description                                                                     | Default    |
| --------------------------- | ------------------------------------------------------------------------------- | ---------- |
| `--preset <preset>`         | Persona preset: all\|founding-5\|executive\|build\|ops\|growth\|custom          | `"all"`    |
| `--persona <csv>`           | Comma-separated persona IDs to install                                          | -          |
| `--harness <csv>`           | Comma-separated harness IDs to sync                                             | -          |
| `--all-harnesses`           | Sync all supported local harnesses                                              | -          |
| `--antigravity-mode <mode>` | Antigravity mode: skills (1x) \| agents (4x)                                    | `"skills"` |
| `--repos-dir <path>`        | Target directory for CrewFlashMob checkout                                      | -          |
| `--dry-run`                 | Preview target repos, personas, and paths without mutating disk                 | -          |
| `--data-dir <path>`         | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -          |
| `--json`                    | Output as JSON (for scripting)                                                  | -          |

```bash
maestro-cli crew setup install --preset <preset> --harness claude-code,codex --dry-run
```

## `maestro-cli crew setup update`

Fast-forward update local CrewFlashMob checkout and re-sync harnesses

| Option                      | Description                                                                     | Default |
| --------------------------- | ------------------------------------------------------------------------------- | ------- |
| `--harness <csv>`           | Comma-separated harness IDs to re-sync                                          | -       |
| `--all-harnesses`           | Re-sync all supported local harnesses                                           | -       |
| `--antigravity-mode <mode>` | Antigravity mode: skills (1x) \| agents (4x)                                    | -       |
| `--repos-dir <path>`        | Target directory for CrewFlashMob checkout                                      | -       |
| `--dry-run`                 | Preview update without mutating disk                                            | -       |
| `--data-dir <path>`         | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`                    | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew setup update --all-harnesses
```

## `maestro-cli crew setup validate`

Run doctor, status, plan smoke check, and Maestro chaos-drill

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew setup validate
```

## `maestro-cli crew setup cancel`

Cancel an in-flight Crew setup installation or update

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew setup cancel
```

## `maestro-cli crew pushback`

List and resolve [CREW-PUSHBACK] decision cards (SafeGate hard-blocks locked)

## `maestro-cli crew pushback list`

List open (or all) Crew pushback decision cards

| Option               | Description                                                                     | Default |
| -------------------- | ------------------------------------------------------------------------------- | ------- |
| `--include-resolved` | Include previously resolved pushbacks                                           | -       |
| `--workspace <id>`   | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`   | Include telemetry across all workspaces                                         | -       |
| `--sanitized`        | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>`  | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`             | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew pushback list --include-resolved
```

## `maestro-cli crew pushback approve <id>`

Approve a Crew pushback decision card

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--persona <slug>`  | Persona slug that raised the pushback                                           | -       |
| `--reason <text>`   | Optional approval note (&lt;= 500 chars)                                        | -       |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew pushback approve <id> --reason "Agreed, ship it"
```

## `maestro-cli crew pushback override <id>`

Override a non-SafeGate pushback decision card (requires --reason)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--reason <text>`   | Mandatory override rationale (&lt;= 500 chars)                                  | -       |
| `--persona <slug>`  | Persona slug that raised the pushback                                           | -       |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew pushback override <id> --reason "Deadline wins"
```

## `maestro-cli crew pushback guidance <id>`

Provide human guidance for a Crew pushback decision card (requires --reason)

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--reason <text>`   | Mandatory guidance text (&lt;= 500 chars)                                       | -       |
| `--persona <slug>`  | Persona slug that raised the pushback                                           | -       |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew pushback guidance <id> --reason "Split it into two PRs"
```

## `maestro-cli crew posture`

Inspect or update editable Crew Rigor & Autonomy posture overrides

## `maestro-cli crew posture get`

Read effective workspace Rigor & Autonomy posture

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--persona <slug>`  | Inspect overrides including a specific persona                                  | -       |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew posture get --json
```

## `maestro-cli crew posture set`

Persist workspace or per-persona Rigor/Autonomy overrides in Maestro cache

| Option               | Description                                                                     | Default |
| -------------------- | ------------------------------------------------------------------------------- | ------- |
| `--rigor <level>`    | Rigor level: off \| lite \| full \| paranoid                                    | -       |
| `--autonomy <level>` | Autonomy level: autopilot \| critical-only \| strategic \| boardroom            | -       |
| `--persona <slug>`   | Scope rigor override to one persona                                             | -       |
| `--clear`            | Clear override and inherit default posture                                      | -       |
| `--workspace <id>`   | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`   | Include telemetry across all workspaces                                         | -       |
| `--sanitized`        | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>`  | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`             | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew posture set --rigor full --autonomy strategic
maestro-cli crew posture set --persona <slug> --clear
```

## `maestro-cli crew watchdog`

Manage Crew anomaly Watchdog alerts

## `maestro-cli crew watchdog ack <alert-id>`

Acknowledge/snooze a Watchdog alert for the rest of its active run

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--persona <slug>`  | Optional persona slug associated with the alert                                 | -       |
| `--run <key>`       | Optional run or slice key associated with the alert                             | -       |
| `--workspace <id>`  | Scope to a specific workspace ID, agent name, or local path                     | -       |
| `--all-workspaces`  | Include telemetry across all workspaces                                         | -       |
| `--sanitized`       | Redact workspace names/codenames with DLP verification stamp                    | -       |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew watchdog ack <alert-id>
```

## `maestro-cli crew federation`

Inspect read-only hosted Crew mirrors across federated SSH peers

## `maestro-cli crew federation peers`

List federated remote peers with hosted Crew mirror status

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output as JSON (for scripting)                                                  | -       |

```bash
maestro-cli crew federation peers --json
```

## `maestro-cli crew analytics`

$0 local Crew analytics (Cost-to-VV Quadrant & Team Chemistry Matrix)

## `maestro-cli crew analytics quadrant`

Compute the Cost-to-VV Efficiency Quadrant scatter report

| Option                | Description                                                                     | Default     |
| --------------------- | ------------------------------------------------------------------------------- | ----------- |
| `--horizon <horizon>` | Horizon: 1w \| 1m \| 1q \| 1y \| all                                            | `"1m"`      |
| `--mode <mode>`       | Window mode: rolling \| calendar                                                | `"rolling"` |
| `--enclave <id>`      | Restrict query to a specific regulated enclave compartment                      | -           |
| `--workspace <id>`    | Scope to a specific workspace ID, agent name, or local path                     | -           |
| `--all-workspaces`    | Include telemetry across all workspaces                                         | -           |
| `--sanitized`         | Redact workspace names/codenames with DLP verification stamp                    | -           |
| `--data-dir <path>`   | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -           |
| `--json`              | Output as JSON (for scripting)                                                  | -           |

```bash
maestro-cli crew analytics quadrant --horizon 1q
```

## `maestro-cli crew analytics chemistry`

Compute the Writer x Verifier Team Chemistry & Friction Matrix

| Option                | Description                                                                     | Default     |
| --------------------- | ------------------------------------------------------------------------------- | ----------- |
| `--horizon <horizon>` | Horizon: 1w \| 1m \| 1q \| 1y \| all                                            | `"1m"`      |
| `--mode <mode>`       | Window mode: rolling \| calendar                                                | `"rolling"` |
| `--enclave <id>`      | Restrict query to a specific regulated enclave compartment                      | -           |
| `--workspace <id>`    | Scope to a specific workspace ID, agent name, or local path                     | -           |
| `--all-workspaces`    | Include telemetry across all workspaces                                         | -           |
| `--sanitized`         | Redact workspace names/codenames with DLP verification stamp                    | -           |
| `--data-dir <path>`   | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -           |
| `--json`              | Output as JSON (for scripting)                                                  | -           |

```bash
maestro-cli crew analytics chemistry --horizon 1m --json
```

## `maestro-cli crew export`

Export sanitized Crew Executive Impact Reviews and Yearbook Cards

## `maestro-cli crew export review`

Export a strictly audited Executive Impact Review (md or json)

| Option                | Description                                                                     | Default     |
| --------------------- | ------------------------------------------------------------------------------- | ----------- |
| `--horizon <horizon>` | Horizon: 1w \| 1m \| 1q \| 1y                                                   | `"1q"`      |
| `--mode <mode>`       | Window mode: rolling \| calendar                                                | `"rolling"` |
| `--output <path>`     | Output file path (resolved via resolveCliPath)                                  | -           |
| `--format <format>`   | Output format: md \| json                                                       | `"md"`      |
| `--enclave <id>`      | Restrict query to a specific regulated enclave compartment                      | -           |
| `--workspace <id>`    | Scope to a specific workspace ID, agent name, or local path                     | -           |
| `--all-workspaces`    | Include telemetry across all workspaces                                         | -           |
| `--sanitized`         | Redact workspace names/codenames with DLP verification stamp                    | -           |
| `--data-dir <path>`   | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -           |
| `--json`              | Output as JSON (for scripting)                                                  | -           |

```bash
maestro-cli crew export review --horizon 1q --output <path> --format md
```

## `maestro-cli crew export yearbook`

Export a Crew Yearbook Card (md, svg, or json; defaults to --sanitized)

| Option                | Description                                                                     | Default     |
| --------------------- | ------------------------------------------------------------------------------- | ----------- |
| `--horizon <horizon>` | Horizon: 1w \| 1m \| 1q \| 1y                                                   | `"1q"`      |
| `--mode <mode>`       | Window mode: rolling \| calendar                                                | `"rolling"` |
| `--output <path>`     | Output file path (resolved via resolveCliPath)                                  | -           |
| `--format <format>`   | Output format: md \| svg \| json                                                | `"md"`      |
| `--sanitized`         | Redact project names, IDs, and secrets with REDACTION VERIFIED (default)        | -           |
| `--unsanitized`       | Include raw workspace/effort names for internal local review                    | -           |
| `--no-blooper`        | Omit the Watercooler Non-VV Blooper Award section                               | -           |
| `--theme <polarity>`  | SVG theme polarity: dark \| light                                               | `"dark"`    |
| `--workspace <id>`    | Scope to a specific workspace ID, agent name, or local path                     | -           |
| `--all-workspaces`    | Include telemetry across all workspaces                                         | -           |
| `--enclave <id>`      | Restrict query to a specific regulated enclave compartment                      | -           |
| `--data-dir <path>`   | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -           |
| `--json`              | Output structured JSON receipt to stdout                                        | -           |

```bash
maestro-cli crew export yearbook --horizon 1y --output <path> --format svg --theme light
```

## `maestro-cli crew packs`

List and manage explicit opt-in for plugin-supplied Crew persona flavor packs

## `maestro-cli crew packs list`

List installed Crew persona flavor packs with provenance and opt-in status

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output structured JSON                                                          | -       |

```bash
maestro-cli crew packs list
```

## `maestro-cli crew packs opt-in <pack-id>`

Explicitly opt in a community Crew persona flavor pack

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output structured JSON                                                          | -       |

```bash
maestro-cli crew packs opt-in <pack-id>
```

## `maestro-cli crew packs opt-out <pack-id>`

Opt out a community Crew persona flavor pack

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output structured JSON                                                          | -       |

```bash
maestro-cli crew packs opt-out <pack-id>
```

## `maestro-cli crew models`

Inspect $0 local Model Efficacy analytics and manage harness profile overrides

## `maestro-cli crew models summary`

Show per-model Strengths, Weaknesses, Verified Pass %, Median Speed, Cost/Pass & Tuning

| Option                | Description                                                                     | Default    |
| --------------------- | ------------------------------------------------------------------------------- | ---------- |
| `--lens <lens>`       | Grouping lens: domain \| taskShape                                              | `"domain"` |
| `--horizon <horizon>` | Horizon: 1w \| 1m \| 1q \| 1y \| all                                            | `"all"`    |
| `--split-versions`    | Split rows by model version instead of grouping versions                        | -          |
| `--enclave <id>`      | Restrict query to a specific regulated enclave compartment                      | -          |
| `--workspace <id>`    | Scope to a specific workspace ID, agent name, or local path                     | -          |
| `--all-workspaces`    | Include telemetry across all workspaces                                         | -          |
| `--sanitized`         | Redact workspace names/codenames with DLP verification stamp                    | -          |
| `--data-dir <path>`   | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -          |
| `--json`              | Output as JSON (for scripting)                                                  | -          |

```bash
maestro-cli crew models summary --lens taskShape --horizon 1m
```

## `maestro-cli crew models profile-set <model-key>`

Atomically update a harness tuning override in $CREW_CONFIG_DIR/model-profiles.json

| Option                            | Description                                                                       | Default |
| --------------------------------- | --------------------------------------------------------------------------------- | ------- |
| `--prompt-weight <weight>`        | Prompt weight: auto \| lean \| guided \| strict                                   | -       |
| `--prefer-single-below <n>`       | Prefer single-agent below slice count (integer 0..12)                             | -       |
| `--board-ceremony <mode>`         | Board ceremony mode: full \| minimal \| off                                       | -       |
| `--mcp-tools <mode>`              | MCP tool mode: off \| minimal \| default                                          | -       |
| `--verifier-ratio <n>`            | Verifier-to-worker ratio (integer 1..8)                                           | -       |
| `--preferred-verifier <provider>` | Preferred verifier provider: anthropic \| openai \| google \| xai \| cross-family | -       |
| `--max-slices <n>`                | Max slices per wave (integer 1..16)                                               | -       |
| `--effort <level>`                | Reasoning effort: low \| medium \| high \| max \| none                            | -       |
| `--custom-guidance <text>`        | Optional custom guidance note (&lt;= 240 chars)                                   | -       |
| `--data-dir <path>`               | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist)   | -       |
| `--json`                          | Output structured JSON                                                            | -       |

```bash
maestro-cli crew models profile-set <model-key> --effort high --max-slices 4
```

## `maestro-cli crew models profile-reset <model-key>`

Atomically remove a custom harness tuning override from $CREW_CONFIG_DIR/model-profiles.json

| Option              | Description                                                                     | Default |
| ------------------- | ------------------------------------------------------------------------------- | ------- |
| `--data-dir <path>` | Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist) | -       |
| `--json`            | Output structured JSON                                                          | -       |

```bash
maestro-cli crew models profile-reset <model-key>
```

## `maestro-cli sqlite`

SQLite: inspect, query, and (with --enable-editing) change a database the way the file preview does

## `maestro-cli sqlite info <path>`

Show a SQLite database's page size and count, free pages, encoding, journal mode, user_version, and application_id, and optionally check its integrity

| Option           | Description                                                                                                                | Default |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--check <mode>` | Also check integrity: quick (PRAGMA quick_check) or full (PRAGMA integrity_check, slower); exits 1 when problems are found | -       |
| `--json`         | Output as JSON (for scripting)                                                                                             | -       |

```bash
maestro-cli sqlite info ./data.db --json
```

## `maestro-cli sqlite tables <path>`

List the tables, views, indexes, and triggers in a SQLite database, with row counts and sizes

| Option       | Description                                                                  | Default |
| ------------ | ---------------------------------------------------------------------------- | ------- |
| `--internal` | Also list internal objects (sqlite_sequence, autoindexes, FTS shadow tables) | -       |
| `--json`     | Output as JSON (for scripting)                                               | -       |

```bash
maestro-cli sqlite tables ./data.db
```

## `maestro-cli sqlite schema <path> <object>`

Show a table's or view's columns (type, affinity, nullability, default, primary key, foreign keys), an index's key columns, and the object's CREATE SQL

| Option          | Description                                                                          | Default |
| --------------- | ------------------------------------------------------------------------------------ | ------- |
| `--kind <kind>` | Pick table, view, index, or trigger when a trigger shares a name with another object | -       |
| `--json`        | Output as JSON (for scripting)                                                       | -       |

```bash
maestro-cli sqlite schema ./data.db users
```

## `maestro-cli sqlite rows <path> <object>`

Show one window of a table's or view's rows, paged with LIMIT/OFFSET and optionally filtered and sorted in SQLite

| Option            | Description                                                                                                                            | Default |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--offset <n>`    | Rows to skip                                                                                                                           | `"0"`   |
| `--limit <n>`     | Rows to show (at most 1000)                                                                                                            | `"50"`  |
| `--sort <column>` | Sort by this column (server side, ties broken by rowid or primary key)                                                                 | -       |
| `--desc`          | Sort descending (needs --sort)                                                                                                         | -       |
| `--filter <expr>` | Filter rows in SQLite, in the viewer's filter language (e.g. "status = active and price > 100", or a bare word to search every column) | -       |
| `--json`          | Output as JSON (for scripting)                                                                                                         | -       |

```bash
maestro-cli sqlite rows ./data.db users --limit 20 --json
```

## `maestro-cli sqlite count <path> <object>`

Count a table's or view's rows, or the rows a filter matches, the way the viewer's footer counts them

| Option            | Description                                                              | Default |
| ----------------- | ------------------------------------------------------------------------ | ------- |
| `--filter <expr>` | Count only the rows this filter matches, in the viewer's filter language | -       |
| `--json`          | Output as JSON (for scripting)                                           | -       |

```bash
maestro-cli sqlite count ./data.db users
```

## `maestro-cli sqlite blob <path> <object> <column>`

Save one BLOB cell to a file, whole, the way the viewer's record view saves it (the database is not changed)

| Option            | Description                                                                                             | Default |
| ----------------- | ------------------------------------------------------------------------------------------------------- | ------- |
| `--rowid <id>`    | The row, by rowid (`sqlite rows --json` lists each row's rowid)                                         | -       |
| `--offset <n>`    | The row, by position: what `sqlite rows --offset <n> --limit 1` shows with the same --sort and --filter | -       |
| `--sort <column>` | Order used to place --offset (as for `sqlite rows`)                                                     | -       |
| `--desc`          | Sort descending (needs --sort)                                                                          | -       |
| `--filter <expr>` | Filter used to place --offset (as for `sqlite rows`)                                                    | -       |
| `--output <file>` | File to write; replaced if it exists                                                                    | -       |
| `--json`          | Output as JSON (for scripting)                                                                          | -       |

```bash
maestro-cli sqlite blob ./data.db files body --rowid 7 --output ./body.bin
```

## `maestro-cli sqlite query <path> <sql>`

Run one read-only statement (SELECT, WITH, VALUES, EXPLAIN, or a read PRAGMA) the way the viewer's Query mode runs it, and show a window of its result; a statement that would write is refused unless --enable-editing, and an error points at the line and token it is about

| Option                        | Description                                                                                                                                                                                                                                                                                                                                                      | Default |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--param <name=value>`        | Bind a parameter (`?1`, `:id`, or `id`) as TEXT (repeatable); values are bound, never spliced into the SQL                                                                                                                                                                                                                                                       | `[]`    |
| `--param-number <name=value>` | Bind a parameter as a number (repeatable)                                                                                                                                                                                                                                                                                                                        | `[]`    |
| `--param-null <name>`         | Bind a parameter as NULL (repeatable)                                                                                                                                                                                                                                                                                                                            | `[]`    |
| `--plan`                      | Show the statement's EXPLAIN QUERY PLAN as a tree instead of its rows (full scans, index searches, temporary sorts); nothing is read from the tables                                                                                                                                                                                                             | -       |
| `--offset <n>`                | Result rows to skip (not with --plan or --output)                                                                                                                                                                                                                                                                                                                | `"0"`   |
| `--limit <n>`                 | Rows to show (at most 1000; not with --plan or --output)                                                                                                                                                                                                                                                                                                         | `"50"`  |
| `--output <file>`             | Write EVERY row to this file instead, whole (Query mode's Export): CSV, or JSON Lines for a .jsonl / .ndjson name; the app writes it                                                                                                                                                                                                                             | -       |
| `--format <format>`           | Export format: csv or jsonl (default: from the --output name)                                                                                                                                                                                                                                                                                                    | -       |
| `--enable-editing`            | Lift the read-only assertion for this one run, as the viewer's Enable editing does in Query mode: a statement that changes the database (INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, ...) runs once in a transaction of its own, the session's first change backing the file up beside itself first. ATTACH, DETACH, VACUUM INTO, and BEGIN/COMMIT stay refused | -       |
| `--dry-run`                   | With --enable-editing, Query mode's Dry run: say what kind of statement it is and what it would change, then change nothing. A write is tried once in a transaction and rolled back (no backup); a read is not run; VACUUM and a writing PRAGMA are not tried                                                                                                    | -       |
| `--json`                      | Output as JSON (for scripting)                                                                                                                                                                                                                                                                                                                                   | -       |

```bash
maestro-cli sqlite query ./data.db "SELECT id, name FROM users" --json
```

## `maestro-cli sqlite history <path>`

List the statements run against a database, newest first, as the viewer's Query mode History rail shows them (runs from the viewer and from `sqlite query` alike)

| Option          | Description                                                      | Default |
| --------------- | ---------------------------------------------------------------- | ------- |
| `--forget <id>` | Forget one entry, by its id or the start of it the listing shows | -       |
| `--clear`       | Forget the database's whole query history                        | -       |
| `--json`        | Output as JSON (for scripting)                                   | -       |

```bash
maestro-cli sqlite history ./data.db
```

## `maestro-cli sqlite log <path>`

List every write made to a database through Maestro, newest first, as the viewer's Log shows it: cell edits, inserts, deletes, Undo, Query-mode writes, and transactions, from the viewer and from this CLI alike. Answers "what did I just do to this database"

| Option        | Description                               | Default |
| ------------- | ----------------------------------------- | ------- |
| `--limit <n>` | Writes to show, newest first              | `"20"`  |
| `--clear`     | Forget the database's whole statement log | -       |
| `--json`      | Output as JSON (for scripting)            | -       |

```bash
maestro-cli sqlite log ./data.db --limit 10
```

## `maestro-cli sqlite set <path> <table> <column>`

Change one cell the way the viewer's table view does: one parameterised UPDATE of the row named by its rowid or primary key. Writes to the database, so it needs --enable-editing; the session's first change backs the file up beside itself first

| Option                        | Description                                                                                                                                                         | Default |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--rowid <id>`                | The row, by rowid (`sqlite rows --json` lists each row's rowid)                                                                                                     | -       |
| `--key <column=value>`        | The row, by primary key: one per key column, the value as TEXT (repeatable; for a table with no reachable rowid)                                                    | `[]`    |
| `--key-number <column=value>` | A primary-key value given as a number (repeatable)                                                                                                                  | `[]`    |
| `--value <text>`              | The new value, bound as TEXT (the column affinity converts it)                                                                                                      | -       |
| `--value-number <n>`          | The new value, bound as a number                                                                                                                                    | -       |
| `--null`                      | Set the cell to NULL                                                                                                                                                | -       |
| `--if-version <version>`      | Change nothing unless the row still has this version (`sqlite rows --json` lists each row's `rowVersions`), so a change made since you read it is never overwritten | -       |
| `--enable-editing`            | Unlock editing for this one call (the tab's "Enable editing"); nothing is written without it                                                                        | -       |
| `--json`                      | Output as JSON (for scripting)                                                                                                                                      | -       |

```bash
maestro-cli sqlite set ./data.db users name --rowid 7 --value "Ada" --enable-editing
```

## `maestro-cli sqlite insert <path> <table>`

Add one row the way the viewer's Insert row does: one parameterised INSERT, columns not given taking their DEFAULT; a NOT NULL, UNIQUE, CHECK, or FOREIGN KEY failure is reported in SQLite's words. Writes to the database, so it needs --enable-editing; the session's first change backs the file up beside itself first

| Option                          | Description                                                                                  | Default |
| ------------------------------- | -------------------------------------------------------------------------------------------- | ------- |
| `--value <column=value>`        | A column value, bound as TEXT (repeatable; the column affinity must keep it as text)         | `[]`    |
| `--value-number <column=value>` | A column value, bound as a number (repeatable)                                               | `[]`    |
| `--null <column>`               | Set a column to NULL (repeatable); a NULL rowid column takes the next rowid                  | `[]`    |
| `--enable-editing`              | Unlock editing for this one call (the tab's "Enable editing"); nothing is written without it | -       |
| `--json`                        | Output as JSON (for scripting)                                                               | -       |

```bash
maestro-cli sqlite insert ./data.db users --value name=Ada --value-number age=36 --enable-editing
```

## `maestro-cli sqlite delete <path> <table>`

Remove one row the way the viewer's record view does: one parameterised DELETE of the row named by its rowid or primary key. Foreign keys are enforced, so a row a child still references is refused in SQLite's words, and rows ON DELETE CASCADE or triggers changed are counted. Needs --enable-editing; the session's first change backs the file up beside itself first

| Option                        | Description                                                                                                                                                     | Default |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--rowid <id>`                | The row, by rowid (`sqlite rows --json` lists each row's rowid)                                                                                                 | -       |
| `--key <column=value>`        | The row, by primary key: one per key column, the value as TEXT (repeatable; for a table with no reachable rowid)                                                | `[]`    |
| `--key-number <column=value>` | A primary-key value given as a number (repeatable)                                                                                                              | `[]`    |
| `--if-version <version>`      | Delete nothing unless the row still has this version (`sqlite rows --json` lists each row's `rowVersions`), so a row changed since you read it is never removed | -       |
| `--enable-editing`            | Unlock editing for this one call (the tab's "Enable editing"); nothing is written without it                                                                    | -       |
| `--json`                      | Output as JSON (for scripting)                                                                                                                                  | -       |

```bash
maestro-cli sqlite delete ./data.db users --rowid 7 --enable-editing
```

## `maestro-cli sqlite undo <path>`

Take back one write the way the viewer's Undo does: apply the `undo` step that sqlite set, insert, or delete printed (with --json, or as the Undo step line): a cell gets its old value back, an inserted row is removed, a deleted row is put back whole with its rowid. Refused, with nothing written, when the row changed since the write. Needs --enable-editing

| Option             | Description                                                                                  | Default |
| ------------------ | -------------------------------------------------------------------------------------------- | ------- |
| `--step <json>`    | The undo step as JSON, or @file holding it                                                   | -       |
| `--enable-editing` | Unlock editing for this one call (the tab's "Enable editing"); nothing is written without it | -       |
| `--json`           | Output as JSON (for scripting)                                                               | -       |

```bash
maestro-cli sqlite undo ./data.db --enable-editing
```

## `maestro-cli sqlite transaction <path> <sql...>`

Run several statements in ONE transaction, the way the viewer's Begin transaction, Run, and Commit or Roll back do in Query mode: each statement (one per argument, in order) sees what the ones before it changed, each one's outcome and rows are printed, and nothing reaches the file unless --commit and every statement succeeded. The first failure stops it and rolls everything back. Needs --enable-editing

| Option             | Description                                                                                                                     | Default |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--commit`         | Commit at the end, when every statement ran                                                                                     | -       |
| `--rollback`       | Roll back at the end: see what the statements do, keep nothing                                                                  | -       |
| `--limit <n>`      | Rows to show per statement that returns rows (at most 1000)                                                                     | `"50"`  |
| `--enable-editing` | Unlock editing for this one call (the tab's "Enable editing"); the session's first change backs the file up beside itself first | -       |
| `--json`           | Output as JSON (for scripting)                                                                                                  | -       |

```bash
maestro-cli sqlite transaction ./data.db "UPDATE users SET name = 'Ada' WHERE id = 7" --commit --enable-editing
```

## `maestro-cli quick-chat`

Drive the Quick Chat window: a floating chat with one agent, summoned by a hotkey

## `maestro-cli quick-chat show`

Open the Quick Chat window (same as the hotkey when it is closed)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat show
```

## `maestro-cli quick-chat hide`

Close the Quick Chat window; the conversation is kept

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat hide
```

## `maestro-cli quick-chat return`

Close the Quick Chat window and bring Maestro forward (the show-Maestro hotkey)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat return
```

## `maestro-cli quick-chat toggle`

Open the window, focus it, or close it (exactly what the hotkey does)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat toggle
```

## `maestro-cli quick-chat status`

Show the window state, the agent, the mode, and the current conversation

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat status --json
```

## `maestro-cli quick-chat send [message...]`

Send a message in the current Quick Chat (starts a chat if none is open); --image attaches images

| Option              | Description                                                  | Default |
| ------------------- | ------------------------------------------------------------ | ------- |
| `--image <path...>` | Image file(s) to send with the message (PNG, JPG, GIF, WebP) | -       |
| `--json`            | Output as JSON (for scripting)                               | -       |

```bash
maestro-cli quick-chat send "What changed on main today?"
```

## `maestro-cli quick-chat new`

Start a new chat (the previous one finishes any reply in progress; an ephemeral one is then deleted). In Daily tab mode it alternates between today's chat and a new tab

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat new
```

## `maestro-cli quick-chat keep [state]`

Keep the current chat as a visible tab on its agent ("off" makes it ephemeral)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat keep on
```

## `maestro-cli quick-chat pin [state]`

Float the window above other windows ("off" lets it fall behind them)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat pin on
```

## `maestro-cli quick-chat tab [target]`

Where the next message goes: a tab id (from status), new, auto, daily (today's Quick Chat YYYY-MM-DD tab), or yesterday (yesterday's, if it still exists); the chat stays there (no target prints it)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat tab new
```

## `maestro-cli quick-chat thinking [mode]`

Show the agent's reasoning: off, on (until the answer arrives), sticky (kept), or cycle (no mode prints it)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat thinking sticky
```

## `maestro-cli quick-chat font [size]`

Text size of the conversation: in, out, reset, or a size such as 120% (no size prints it)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat font 120%
maestro-cli quick-chat font reset
```

## `maestro-cli quick-chat agent <agent-id>`

Switch Quick Chat to another agent and start a new chat there

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat agent <agent-id>
```

## `maestro-cli quick-chat reveal [message-id]`

Open a tab of the chat in the main Maestro window: the tab a message went to, or the latest

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat reveal
```

## `maestro-cli quick-chat new-tab [message-id]`

Send a message to a new tab instead of the tab it went to: out of the queue, or stopped and sent again if it already ran (default: the latest queued one)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat new-tab <message-id>
```

## `maestro-cli quick-chat steer [message-id]`

Steer a queued message into the reply already running in its tab, so the agent changes course now instead of answering it afterwards (default: the latest steerable one)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat steer <message-id>
```

## `maestro-cli quick-chat history`

List the recent chats, newest first (what the window's History button shows)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat history
```

## `maestro-cli quick-chat recall <chat>`

Bring back a recent chat (its agent, tab, and messages): its number in `history`, its id, or an id prefix

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat recall <chat>
```

## `maestro-cli quick-chat stop`

Stop the replies in progress and withdraw the messages still queued

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli quick-chat stop
```

## `maestro-cli quick-chat bounds`

Move or resize the window, as dragging it does, and remember it (--height is the conversation height)

| Option          | Description                                 | Default |
| --------------- | ------------------------------------------- | ------- |
| `--x <px>`      | Left edge, in screen points (give with --y) | -       |
| `--y <px>`      | Top edge, in screen points (give with --x)  | -       |
| `--width <px>`  | Width                                       | -       |
| `--height <px>` | Height of the conversation shape            | -       |
| `--json`        | Output as JSON (for scripting)              | -       |

```bash
maestro-cli quick-chat bounds --x 200 --y 120 --width 640
```

## `maestro-cli cadenza`

Open small cadenza views to display or track work in the Maestro desktop app

## `maestro-cli cadenza open <id>`

Open (or replace by id) a cadenza view

| Option                   | Description                                                                                                         | Default |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- | ------- |
| `--type <type>`          | tracker \| file \| markdown \| image \| code \| view \| html \| decision (default: tracker)                         | -       |
| `--title <text>`         | Header label for the panel                                                                                          | -       |
| `--body <text>`          | Body content - tracker line, markdown/code source, JSON block spec (--type view), HTML document, or decision prompt | -       |
| `--body-file <path>`     | Read body content from a file (markdown, view JSON, code, or HTML)                                                  | -       |
| `--path <path>`          | File/image path (required for file and image; for --type code, shows that file as a snippet)                        | -       |
| `--lang <lang>`          | Language for --type code highlighting (inferred from --path if omitted)                                             | -       |
| `--option <label:value>` | A decision button (repeatable); clicking replies value to --agent. Requires --type decision                         | `[]`    |
| `-c, --color <color>`    | green \| yellow \| orange \| red \| theme (default: theme)                                                          | -       |
| `-a, --agent <id>`       | Owning agent - lets a file cadenza expand into its tab, and the reply target for --type decision                    | -       |
| `--json`                 | Output as JSON (for scripting)                                                                                      | -       |

```bash
maestro-cli cadenza open build --type tracker --title "Build" --body "Compiling..." --color orange
```

## `maestro-cli cadenza update <id>`

Update fields of an open cadenza in place (the living view)

| Option                | Description                                        | Default |
| --------------------- | -------------------------------------------------- | ------- |
| `--title <text>`      | New header label                                   | -       |
| `--body <text>`       | New body content (tracker line or markdown source) | -       |
| `--body-file <path>`  | Read new body content from a file                  | -       |
| `--path <path>`       | New file/image path                                | -       |
| `-c, --color <color>` | green \| yellow \| orange \| red \| theme          | -       |
| `--json`              | Output as JSON (for scripting)                     | -       |

```bash
maestro-cli cadenza update build --body "Compiled in 3.2s" --color green
```

## `maestro-cli cadenza close <id>`

Close a cadenza view by id

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli cadenza close build
```

## `maestro-cli movement`

Compose the agent-driven movement (free-placed data views) in the Maestro main window

## `maestro-cli movement begin <id>`

Reserve a host-rendered Concerto shell without opening the stage

| Option           | Description                                  | Default |
| ---------------- | -------------------------------------------- | ------- |
| `--title <text>` | Concerto title shown in its frame            | -       |
| `--x <px>`       | X position (px from the Concerto stage left) | -       |
| `--y <px>`       | Y position (px from the Concerto stage top)  | -       |
| `--width <px>`   | Shell width in px (default: 880)             | -       |
| `--height <px>`  | Shell height in px (default: 560)            | -       |
| `--json`         | Output as JSON (for scripting)               | -       |

```bash
maestro-cli movement begin release --title "Release board"
```

## `maestro-cli movement add <id>`

Add or replace a native data view or HTML mockup without opening the stage

| Option               | Description                                                             | Default |
| -------------------- | ----------------------------------------------------------------------- | ------- |
| `--type <type>`      | view \| html (default: view)                                            | -       |
| `--x <px>`           | X position (px from movement left)                                      | -       |
| `--y <px>`           | Y position (px from movement top)                                       | -       |
| `--width <px>`       | Item width in px (default: 500 view, 880 html)                          | -       |
| `--height <px>`      | Optional fixed item height in px (default: fit content)                 | -       |
| `--title <text>`     | Item header title                                                       | -       |
| `--body <content>`   | Block spec JSON for --type view, or a complete document for --type html | -       |
| `--body-file <path>` | Read the view JSON or HTML document from a file                         | -       |
| `--html-file <path>` | Read an HTML document from a file (implies --type html)                 | -       |
| `--json`             | Output as JSON (for scripting)                                          | -       |

```bash
maestro-cli movement add status --type view --body-file status.json --x 0 --y 0
```

## `maestro-cli movement update <id>`

Update fields of an existing movement item in place

| Option               | Description                                                | Default |
| -------------------- | ---------------------------------------------------------- | ------- |
| `--type <type>`      | Switch or confirm the item type: view \| html              | -       |
| `--x <px>`           | New X position                                             | -       |
| `--y <px>`           | New Y position                                             | -       |
| `--width <px>`       | New width                                                  | -       |
| `--height <px>`      | New fixed height                                           | -       |
| `--title <text>`     | New title                                                  | -       |
| `--body <content>`   | New block spec JSON or HTML document                       | -       |
| `--body-file <path>` | Read the new view JSON or HTML document from a file        | -       |
| `--html-file <path>` | Read a new HTML document from a file (implies --type html) | -       |
| `--json`             | Output as JSON (for scripting)                             | -       |

```bash
maestro-cli movement update status --title "Status (live)"
```

## `maestro-cli movement move <id>`

Reposition a movement item

| Option     | Description                    | Default |
| ---------- | ------------------------------ | ------- |
| `--x <px>` | New X position                 | -       |
| `--y <px>` | New Y position                 | -       |
| `--json`   | Output as JSON (for scripting) | -       |

```bash
maestro-cli movement move status --x 520 --y 0
```

## `maestro-cli movement remove <id>`

Remove a movement item by id

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli movement remove status
```

## `maestro-cli movement clear`

Remove all movement items

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli movement clear
```

## `maestro-cli movement progress <id>`

Report one Concerto track's current design phase and subdivision

| Option              | Description                                                                           | Default |
| ------------------- | ------------------------------------------------------------------------------------- | ------- |
| `--title <text>`    | Concerto title shown in the pipeline                                                  | -       |
| `--phase <phase>`   | composing \| refining \| arranging \| reviewing \| testing                            | -       |
| `--step <n>`        | Active one-based substep (default: 1)                                                 | -       |
| `--steps <n>`       | Planned substeps in this phase, 1 through 8 (default: 1)                              | -       |
| `--notes <pattern>` | Comma-separated quarter/eighth/sixteenth notes with optional +dotted, +triad, or +tie | -       |
| `--json`            | Output as JSON (for scripting)                                                        | -       |

```bash
maestro-cli movement progress track-1 --title "Auth rewrite" --phase refining --step 2 --steps 4
```

## `maestro-cli movement state`

Read the current movement layout (items + size) to compose around it

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli movement state --json
```

## `maestro-cli movement inspect <id>`

Capture a visible HTML Movement preview (requires an open stage) and diagnostics

| Option           | Description                                       | Default |
| ---------------- | ------------------------------------------------- | ------- |
| `--output <png>` | Write the live mockup screenshot to this PNG path | -       |
| `--json`         | Output as JSON (for scripting)                    | -       |

```bash
maestro-cli movement inspect mockup --output ./mockup.png
```

## `maestro-cli movement interact <id>`

Interact with a live HTML Movement by CSS selector

| Option               | Description                                            | Default |
| -------------------- | ------------------------------------------------------ | ------- |
| `--click <selector>` | Click the matching element                             | -       |
| `--type <selector>`  | Enter text into the matching input or editable element | -       |
| `--value <text>`     | Text used with --type                                  | -       |
| `--json`             | Output as JSON (for scripting)                         | -       |

```bash
maestro-cli movement interact mockup --click "#save"
```

## `maestro-cli app-stats`

Show what Maestro costs this computer, as Debug: View Application Stats does: memory, CPU and processes for Electron, agent trees and the model server, resident local models, and Local Models disk

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli app-stats
maestro-cli app-stats --json
```

## `maestro-cli logs`

Read or clear the System Log Viewer's logs: Maestro's own log and the model server's, interleaved newest first (default: show)

## `maestro-cli logs show`

Print the logs the viewer shows, in its Export format

| Option                | Description                                                                                   | Default |
| --------------------- | --------------------------------------------------------------------------------------------- | ------- |
| `--source <ids>`      | Sources to read, comma-separated (default: all): maestro, model-server                        | -       |
| `--level <levels>`    | Levels to keep, comma-separated (default: all): debug, info, warn, error, toast, autorun, cue | -       |
| `--context <context>` | Only entries from this context (e.g. WebServer)                                               | -       |
| `--since <time>`      | Only entries since then: 30m, 2h, ISO-8601, or epoch                                          | -       |
| `--search <text>`     | Keep entries whose message, context or data contain this text                                 | -       |
| `--limit <n>`         | Keep only the newest n matching entries                                                       | -       |
| `-o, --output <file>` | Write the entries to a file instead, as Export does                                           | -       |
| `--json`              | Output as JSON (for scripting)                                                                | -       |

```bash
maestro-cli logs show --source model-server --level warn,error
maestro-cli logs show --search load_model --limit 50
maestro-cli logs show --output ~/Desktop/maestro-logs.txt
```

## `maestro-cli logs clear`

Clear Maestro's own log, as the viewer's Clear button does (file logs are kept)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli logs clear
maestro-cli logs clear --json
```

## `maestro-cli support-package`

Write a sanitized support (debug) package zip, as Create Debug Package does, without a save dialog

| Option               | Description                                                                                                       | Default |
| -------------------- | ----------------------------------------------------------------------------------------------------------------- | ------- |
| `-o, --output <dir>` | Directory to write maestro-debug-&lt;timestamp>.zip into (created if missing; ~ expanded)                         | -       |
| `--no-logs`          | Leave out application logs                                                                                        | -       |
| `--no-errors`        | Leave out recent errors                                                                                           | -       |
| `--no-sessions`      | Leave out agent/session metadata                                                                                  | -       |
| `--no-group-chats`   | Leave out group chat metadata                                                                                     | -       |
| `--no-batch-state`   | Leave out Auto Run state                                                                                          | -       |
| `--allow-secrets`    | Write the package even when the secret screen finds a possible credential (default: refuse and list them, masked) | -       |
| `--json`             | Output as JSON (for scripting)                                                                                    | -       |

```bash
maestro-cli support-package --output ~/Desktop --no-sessions
```

## `maestro-cli feedback`

Send Feedback from the CLI: check gh, find duplicates, +1 an issue, or file a new one (open the modal with `open feedback`)

## `maestro-cli feedback auth`

Check that the GitHub CLI (gh) is installed, logged in, and allowed to file on the feedback repo (required to file); names the gh account, and prints the login command when signing in can fix it

| Option    | Description                                          | Default |
| --------- | ---------------------------------------------------- | ------- |
| `--fresh` | Skip the cached verdict (after logging in elsewhere) | -       |
| `--json`  | Output as JSON (for scripting)                       | -       |

```bash
maestro-cli feedback auth --json
```

## `maestro-cli feedback login`

Sign the GitHub CLI in for feedback (gh auth login, device code + browser), as the modal's "Log in to GitHub" does

| Option   | Description                               | Default |
| -------- | ----------------------------------------- | ------- |
| `--json` | Output the result as JSON (for scripting) | -       |

```bash
maestro-cli feedback login
```

## `maestro-cli feedback accounts`

List the provider accounts the Feedback chat can run as, in the order it tries them (first usable one wins)

| Option        | Description                                                               | Default |
| ------------- | ------------------------------------------------------------------------- | ------- |
| `--use <key>` | Make this account (a key from the list) the one the next chat tries first | -       |
| `--clear`     | Forget the remembered account and pick automatically again                | -       |
| `--json`      | Output as JSON (for scripting)                                            | -       |

```bash
maestro-cli feedback accounts --json
```

## `maestro-cli feedback diagnose`

Read the live app state the Feedback chat starts from: agents that are busy, errored, limit-paused, retrying, or running Auto Run, plus recent warnings and errors (redacted, read-only)

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli feedback diagnose --json
```

## `maestro-cli feedback search <query>`

Search RunMaestro/Maestro for issues matching a description

| Option   | Description                    | Default |
| -------- | ------------------------------ | ------- |
| `--json` | Output as JSON (for scripting) | -       |

```bash
maestro-cli feedback search "queue drops a message"
```

## `maestro-cli feedback submit`

File a GitHub issue exactly as the Feedback modal does. Stops on likely duplicates unless --force

| Option                      | Description                                                                                          | Default |
| --------------------------- | ---------------------------------------------------------------------------------------------------- | ------- |
| `-c, --category <category>` | bug \| feature \| improvement \| general                                                             | -       |
| `-s, --summary <text>`      | One-line summary (max 120 chars; becomes the title)                                                  | -       |
| `-e, --expected <text>`     | Expected behavior (bug) or desired outcome (other categories)                                        | -       |
| `-a, --actual <text>`       | Actual behavior (bug) or details (other categories)                                                  | -       |
| `--steps <text>`            | Steps to reproduce                                                                                   | -       |
| `--context <text>`          | Additional context                                                                                   | -       |
| `--attach <image...>`       | Screenshots to attach: PNG, JPG, GIF, or WebP, up to 5 files, 10 MB each                             | -       |
| `--support-package`         | Generate a sanitized support package and link it from the issue (the modal checkbox)                 | -       |
| `--force`                   | File even when possible duplicates exist                                                             | -       |
| `--allow-secrets`           | File even when the secret screen finds a possible credential (default: refuse and list them, masked) | -       |
| `--json`                    | Output as JSON (for scripting)                                                                       | -       |

```bash
maestro-cli feedback submit --category bug --summary "Queue drops a message" --expected "It runs" --actual "It vanishes"
```

## `maestro-cli feedback subscribe <issue>`

Add a +1 to an existing issue instead of filing a duplicate

| Option             | Description                                                                    | Default |
| ------------------ | ------------------------------------------------------------------------------ | ------- |
| `--comment <text>` | Also post this comment on the issue                                            | -       |
| `--allow-secrets`  | Post the comment even when the secret screen finds a possible credential in it | -       |
| `--json`           | Output as JSON (for scripting)                                                 | -       |

```bash
maestro-cli feedback subscribe 1234 --comment "Also seen on 1.4"
```

## `maestro-cli stats`

Show aggregated Usage Dashboard metrics for a time range

| Option                | Description                                                      | Default |
| --------------------- | ---------------------------------------------------------------- | ------- |
| `-r, --range <range>` | Time range: day, week, month, quarter, year, all (default: week) | -       |
| `--json`              | Output the full aggregation object as JSON                       | -       |

```bash
maestro-cli stats --range month --json
```

## `maestro-cli stats models`

Show what every model other than a provider's own did: sources, tasks, agents on a model source, System One and the token proxy (the Usage Dashboard's Models tab)

| Option                | Description                                                      | Default |
| --------------------- | ---------------------------------------------------------------- | ------- |
| `-r, --range <range>` | Time range: day, week, month, quarter, year, all (default: week) | -       |
| `--json`              | Output the full model usage record as JSON                       | -       |

```bash
maestro-cli stats models --range week --json
```

## `maestro-cli stats-tokens`

Show token usage, cost, tokens per second (average and peak) per provider and model, and the throughput level

| Option                | Description                                                      | Default |
| --------------------- | ---------------------------------------------------------------- | ------- |
| `-r, --range <range>` | Time range: day, week, month, quarter, year, all (default: week) | -       |
| `--refresh`           | Re-read changed transcripts instead of the app's cached result   | -       |
| `--json`              | Output the full token usage object as JSON                       | -       |

```bash
maestro-cli stats-tokens --range week --json
```

## `maestro-cli stats-lifetime`

Show lifetime usage (About's Global Statistics): cost, tokens and sessions per provider and source, and the first-use date

| Option   | Description                                   | Default |
| -------- | --------------------------------------------- | ------- |
| `--json` | Output the full lifetime usage object as JSON | -       |

```bash
maestro-cli stats-lifetime --json
```

## `maestro-cli leaderboard-standing`

Show your leaderboard standing (About's standing strip): your rank, and the conductors directly ahead and behind with the time between you

| Option   | Description                        | Default |
| -------- | ---------------------------------- | ------- |
| `--json` | Output the standing object as JSON | -       |

```bash
maestro-cli leaderboard-standing --json
```

## `maestro-cli achievement-card`

Copy or save your achievement share card (About's Share Your Card): the same PNG the preview shows

| Option                   | Description                                                                              | Default |
| ------------------------ | ---------------------------------------------------------------------------------------- | ------- |
| `-o, --output <png>`     | Write the PNG here (no save dialog; ~ expanded)                                          | -       |
| `--copy`                 | Put the card on the clipboard                                                            | -       |
| `--background <n\|name>` | The painting to draw on, by number or name (default: the one last chosen in the preview) | -       |
| `--list-backgrounds`     | List the paintings and exit                                                              | -       |
| `--json`                 | Output the result as JSON                                                                | -       |

```bash
maestro-cli achievement-card --output ~/Desktop/achievements.png
```

## `maestro-cli stats-project-tokens`

Show the token usage this machine's host answers a peer for projects kept here (SSH and hosted agents)

| Option             | Description                                               | Default |
| ------------------ | --------------------------------------------------------- | ------- |
| `--provider <id>`  | Provider id (claude-code, codex, ...)                     | -       |
| `--project <path>` | Working directory on this machine (repeatable)            | `[]`    |
| `--json`           | Output the conversations and unreadable providers as JSON | -       |

```bash
maestro-cli stats-project-tokens --provider claude-code --project /srv/app --json
```

## `maestro-cli stats-indexing`

Show progress of a usage-data scan (a one-time re-read after an upgrade, or a first index)

| Option                | Description                                                   | Default |
| --------------------- | ------------------------------------------------------------- | ------- |
| `--wait`              | Block until no scan is running, printing progress each second | -       |
| `--timeout <seconds>` | With --wait, give up after this many seconds (exit code 1)    | -       |
| `--json`              | Output as JSON                                                | -       |

```bash
maestro-cli stats-indexing --json
maestro-cli stats-indexing --wait --timeout 300
```

## `maestro-cli stats-query <sql>`

Run a read-only SQL query against the stats database (SELECT / read PRAGMA only)

| Option                | Description                                                       | Default |
| --------------------- | ----------------------------------------------------------------- | ------- |
| `-p, --param <value>` | Bind a value to a positional ? placeholder (repeatable, in order) | `[]`    |
| `--json`              | Output rows as JSON instead of a tab-separated table              | -       |

```bash
maestro-cli stats-query "SELECT agent_id, COUNT(*) FROM query_events WHERE start_time > ? GROUP BY agent_id" --param 1760000000000
```

## `maestro-cli stats-season`

Show the year's stats and cast behind the Season in Review film (December 1 to January 15)

| Option   | Description                                | Default |
| -------- | ------------------------------------------ | ------- |
| `--json` | Output the stats and the film plan as JSON | -       |

```bash
maestro-cli stats-season --json
```

## `maestro-cli stats-delegation`

Show the delegation split (interactive vs Auto Run vs Auto Drive turns vs Cue runs) for a range and per day

| Option                | Description                                                      | Default |
| --------------------- | ---------------------------------------------------------------- | ------- |
| `-r, --range <range>` | Time range: day, week, month, quarter, year, all (default: week) | -       |
| `--json`              | Output totals, delegated share, and the per-day split as JSON    | -       |

```bash
maestro-cli stats-delegation --range month --json
```

## `maestro-cli stats-cue`

Show the Usage Dashboard Cue tab: run totals, durations, and per-pipeline breakdowns

| Option                     | Description                                                          | Default |
| -------------------------- | -------------------------------------------------------------------- | ------- |
| `-r, --range <range>`      | Time range: day, week, month, quarter, year, all (default: week)     | -       |
| `--exclude-trigger <type>` | Leave out a trigger type, like the Cue tab filter chips (repeatable) | `[]`    |
| `--json`                   | Output the full Cue statistics object as JSON                        | -       |

```bash
maestro-cli stats-cue --range week --json
```

## `maestro-cli stats-plan-usage`

Show the last sampled plan usage per Anthropic (Claude), OpenAI (Codex), and Antigravity account

| Option                  | Description                                      | Default |
| ----------------------- | ------------------------------------------------ | ------- |
| `--provider <provider>` | Only one provider: claude, codex, or antigravity | -       |
| `--json`                | Output the accounts as JSON                      | -       |

```bash
maestro-cli stats-plan-usage --provider claude --json
```

## `maestro-cli stats-agents`

Show Agents Over Time: agents that existed each day, plus created and deleted

| Option                | Description                                                      | Default |
| --------------------- | ---------------------------------------------------------------- | ------- |
| `-r, --range <range>` | Time range: day, week, month, quarter, year, all (default: week) | -       |
| `--json`              | Output the daily series as JSON                                  | -       |

```bash
maestro-cli stats-agents --range month --json
```

## `maestro-cli stats-activity`

Show Auto Run runs, wizard runs, resilience outages, Auto Drive answers, and shortcut presses for a range and per day

| Option                | Description                                                      | Default |
| --------------------- | ---------------------------------------------------------------- | ------- |
| `-r, --range <range>` | Time range: day, week, month, quarter, year, all (default: week) | -       |
| `--json`              | Output totals and the daily counts as JSON                       | -       |

```bash
maestro-cli stats-activity --range week --json
```

## `maestro-cli stats-refusals`

Show refused turns, what came of them, and the refusal rate, by model, category, agent and surface

| Option                | Description                                                      | Default |
| --------------------- | ---------------------------------------------------------------- | ------- |
| `-r, --range <range>` | Time range: day, week, month, quarter, year, all (default: week) | -       |
| `--json`              | Output the summary and the daily counts as JSON                  | -       |

```bash
maestro-cli stats-refusals --range month --json
```

## `maestro-cli stats-refusals-import`

Import past refusals from the Claude Code transcripts on this machine, as counts with no rate (the Import button of the Refusals tab)

| Option       | Description                                   | Default |
| ------------ | --------------------------------------------- | ------- |
| `--days <n>` | How many days back to read (default: 30)      | -       |
| `--status`   | Show how the last import went, and start none | -       |
| `--cancel`   | Stop the running import; nothing is added     | -       |
| `--json`     | Output the final import state as JSON         | -       |

```bash
maestro-cli stats-refusals-import --days 30
maestro-cli stats-refusals-import --status --json
```

## `maestro-cli stats-export`

Export everything the Usage Dashboard reads for a range (the Export button)

| Option                  | Description                                                      | Default |
| ----------------------- | ---------------------------------------------------------------- | ------- |
| `-o, --output <path>`   | File to write (a .zip of CSVs, or a .json file)                  | -       |
| `-f, --format <format>` | csv (a zip of CSV files) or json (default: csv)                  | -       |
| `-r, --range <range>`   | Time range: day, week, month, quarter, year, all (default: week) | -       |
| `--json`                | Output the result (path, row counts, notes) as JSON              | -       |

```bash
maestro-cli stats-export --format csv --output ./usage.zip --range all
```

## `maestro-cli plugin`

Author, validate, sign, and package Maestro plugins

## `maestro-cli plugin list`

Read installed plugin versions, load status, and enable state from the desktop

| Option   | Description    | Default |
| -------- | -------------- | ------- |
| `--json` | Output as JSON | -       |

```bash
maestro-cli plugin list --json
```

## `maestro-cli plugin update <dir>`

Update an installed plugin from a local package directory, preserving data

| Option   | Description                                  | Default |
| -------- | -------------------------------------------- | ------- |
| `--json` | Output the resulting plugin registry as JSON | -       |

```bash
maestro-cli plugin update ./my-plugin
```

## `maestro-cli plugin init [dir]`

Scaffold a new plugin in &lt;dir> (defaults to the current directory)

| Option             | Description                                          | Default |
| ------------------ | ---------------------------------------------------- | ------- |
| `--tier <0\|1\|2>` | Plugin trust/capability tier (default 1)             | -       |
| `--id <id>`        | Plugin id (defaults to a slug of the directory name) | -       |
| `--name <name>`    | Human-readable plugin name (defaults to the id)      | -       |
| `--force`          | Scaffold into a non-empty directory                  | -       |
| `--json`           | Output as JSON (for scripting)                       | -       |

```bash
maestro-cli plugin init ./my-plugin --tier 1 --id my-plugin
```

## `maestro-cli plugin validate [dir]`

Validate &lt;dir>/plugin.json and, when present, its signature.json

| Option                 | Description                                                                            | Default |
| ---------------------- | -------------------------------------------------------------------------------------- | ------- |
| `--trusted-key <keys>` | Comma-separated base64 public keys to treat as trusted when resolving signature status | -       |
| `--json`               | Output as JSON (for scripting)                                                         | -       |

```bash
maestro-cli plugin validate ./my-plugin
```

## `maestro-cli plugin sign <dir>`

Sign &lt;dir> with ed25519 and write signature.json

| Option             | Description                                                 | Default |
| ------------------ | ----------------------------------------------------------- | ------- |
| `--key <path>`     | Private key to sign with (PEM, or base64-encoded PKCS8 DER) | -       |
| `--gen-key`        | Generate a fresh ed25519 keypair (requires --key-out)       | -       |
| `--key-out <path>` | Where to write the generated private key (with --gen-key)   | -       |
| `--json`           | Output as JSON (for scripting)                              | -       |

```bash
maestro-cli plugin sign ./my-plugin --key ./signing.pem
```

## `maestro-cli plugin pack <dir>`

Package &lt;dir> into a distributable archive (excludes node_modules/.git/keys)

| Option         | Description                                            | Default |
| -------------- | ------------------------------------------------------ | ------- |
| `--out <file>` | Output archive path (default &lt;id>-&lt;version>.tgz) | -       |
| `--json`       | Output as JSON (for scripting)                         | -       |

```bash
maestro-cli plugin pack ./my-plugin --out my-plugin-1.0.0.tgz
```

## `maestro-cli mcp`

Model Context Protocol bridge for Maestro plugin tools

## `maestro-cli mcp serve`

Run an MCP stdio server exposing registered plugin tools (spawned by an agent via its MCP config)

| Option       | Description                                   | Default |
| ------------ | --------------------------------------------- | ------- |
| `--tab <id>` | Originating desktop tab id (diagnostics only) | -       |

```bash
maestro-cli mcp serve
```
