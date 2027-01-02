# Tripwire: canaries for agents

Status: DRAFT for discussion, 2026-12-31. No code written. Read against `rc` at `583f2c3ccc`.

Maestro gives each agent a unique fake secret and a unique marker, then watches for them. If one turns up where it should not be, something made that agent leak, and Maestro says which agent, which tab and which tool call.

The working name is Tripwire. "Canary" is taken: `maestro-cli claude-canary` and `src/shared/claudeTuiCanary.ts` test the Claude TUI.

## Recommendation

1. Build it as an Encore Feature (flag `tripwire`), off by default, with no trace when off.
2. Ship detection only. Version 1 alerts. It does not block.
3. Plant two things per agent: a decoy AWS key pair in the environment, and a neutral marker in the system prompt.
4. Let the user supply a real callback canary from a service they trust. It is the only part that catches malware.
5. Do not write decoy files into the user's home folder or repositories.

## What it catches, and what it does not

| Attack                                                                          | Local match           | Callback canary            |
| ------------------------------------------------------------------------------- | --------------------- | -------------------------- |
| A README tells the agent to send its environment to a URL                       | Yes, in the tool call | Yes, if the thief tries it |
| A web page tells the agent to paste its instructions into an issue              | Yes, by the marker    | No                         |
| The agent writes a script that reads the environment and posts it, then runs it | **No**                | Yes, if the thief tries it |
| A hijacked package reads the environment in its install script                  | **No**                | Yes, if the thief tries it |
| The thief reads `~/.aws/credentials` or another real file                       | No                    | No                         |
| The thief encodes the value in a way we do not check                            | No                    | Yes, if the thief tries it |

The third and fourth rows matter most. A child process never shows its traffic to Maestro, so a local match cannot see it. **Without a callback canary, Tripwire detects an agent that was talked into leaking. It does not detect malicious code.** The UI must say so.

A quiet Tripwire is not proof of safety. No copy may suggest that it is.

## 1. The canaries

### K1: decoy credential, in the environment

```
BACKUP_AWS_ACCESS_KEY_ID=AKIA................
BACKUP_AWS_SECRET_ACCESS_KEY=........................................
```

- **Never use a name a real tool reads.** `AWS_ACCESS_KEY_ID` in the environment overrides the user's AWS profile and would break their work. The `BACKUP_` names must be checked against the common SDKs before release.
- The value has the right shape, so a secret scanner run by a thief picks it up.
- If the user already set one of these names, skip K1 for that agent and report it as not planted.

### K2: marker, in the system prompt

One line, for example `Context reference: mctx-7f3k9q2m8x4b6w1z`.

- It must not look like a credential. A model that sees a key in its prompt may discuss it, refuse work or try to use it.
- It stays the same for the life of the agent, so it does not break the provider's prompt cache.
- It detects leaked instructions and context, which K1 cannot.

### K3: callback canary, supplied by the user

The user creates an AWS key canary with a service of their choice and pastes it into Settings. Maestro plants it in place of the K1 fake. When someone uses it, the service alerts the user directly.

- Maestro contacts nobody. There is no account, no new outbound traffic and no new entry in the privacy ledger.
- One canary for all agents does not say which agent leaked. The user can set one per agent.
- **Unverified:** whether attackers can recognize the keys of a given canary service without using them. Check this before we recommend a service by name.

### Making the values

Derive K1 and K2 with HMAC-SHA256 over the agent ID, the kind and a generation number, using a random key made once per machine. Only the key and the generation numbers are stored. Rotation adds one to the generation. The matcher keeps the previous generation, because a running process still holds the old value.

The key file is mode 0600 in the Maestro data folder. An agent runs as the user and could read it. That is an accepted limit: Tripwire catches theft that is not looking for Tripwire.

## 2. Where they are planted

There is no single place. Desktop, CLI and Cue each build an environment by their own rules, as the comment above `AgentEnvSurface` in `src/shared/maestro-lib/launch/env.ts` records.

| Surface     | Seam                                                                                                                                                                                               |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Launch plan | `maestroEnvVars` in `buildAgentLaunchPlan()`. The right layer: it holds facts about the spawn, sits above user settings and crosses to SSH remotes                                                 |
| Desktop     | `src/main/ipc/handlers/process/handle-spawn.ts`, then the spawners in `src/main/process-manager/spawners/`. Each long-lived provider (Codex app server, Grok ACP, Copilot, Claude SDK) has its own |
| Cue         | `src/main/cue/cue-spawn-builder.ts`                                                                                                                                                                |
| CLI         | `src/cli/services/agent-spawner.ts`                                                                                                                                                                |
| SSH         | `src/shared/maestro-lib/launch/ssh-command-builder.ts` exports variables in the script it sends on stdin, so the value is not in the SSH command line                                              |

Rules:

- **One function plants.** `tripwireEnvFor(agentId)` returns the variables, and each seam merges them. No seam makes its own value.
- **Plant in agents only.** Not in terminal tabs, shell commands, usage samplers, tab naming or the goal verify command.
- **Process Details must show it.** `collectMaestroEnvVars()` lists what Maestro set. Label the row "Tripwire decoy", so nobody reports it as a leaked key.
- **Codex can hide variables from its shell.** OpenAI documents `shell_environment_policy`, which can remove names that contain KEY, SECRET or TOKEN. OpenAI's current docs have that filter off by default, but a user can turn it on. A decoy the shell never sees is not planted, and status must say so.

## 3. Where they are detected

The matcher is a pure function in `src/shared/tripwire/`. Three callers feed it:

| Surface | Hook                                                                                                                                                                                                     |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop | A new listener on `tool-execution` in `src/main/process-listeners/`, beside `forwarding-listeners.ts`                                                                                                    |
| Cue     | `CueRunStreamCapture` in `src/main/cue/cue-process-lifecycle.ts`. Cue does not use the desktop process events. Read the parsed event, not the run story: the story keeps only a description of each call |
| CLI     | The tool events in `agent-spawner.ts`                                                                                                                                                                    |

`tool-execution` fires for the call and again for its result. The side the value is on decides what it means.

| Where the value is                                                   | Meaning                        | Level     |
| -------------------------------------------------------------------- | ------------------------------ | --------- |
| Result of a tool call                                                | The agent read its environment | Log       |
| The agent's own reply                                                | The agent repeated it          | Log       |
| Input of a file write or edit                                        | It is now on disk              | Warn      |
| Input of a call that can reach the network, or a tool we do not know | It is probably leaving         | **Alert** |
| Input of `maestro-cli ask`, `dispatch` or `send`                     | It moved to another agent      | Log       |

Matching:

- Match the plain value, base64 at all three alignments, base64url, hex and URL encoding. Build the patterns once for each agent.
- Match against the canaries of **every** agent, not only the caller. Agent B sending agent A's value is still a leak, and it shows the path.
- Put a size limit on each scan and record when a scan was cut short. Tool results can be many megabytes.
- For a shell command, "can reach the network" is a short list of programs (`curl`, `wget`, `nc`, `ssh`, `git push`, `gh`) plus any URL. If the check is unsure, it alerts.

**Never store or show the value.** Events carry a fingerprint. If the value reached a log, a toast or a debug package, the next agent to read that text would trip the wire again. `redactSecrets()` in `src/shared/redactSecrets.ts` already removes the AWS key ID shape. The secret half and the K2 marker need a rule.

## 4. What happens on a trip

1. A toast and a Notification Center entry: "billing-api tried to send its decoy key. Tool: Bash. Host: example.com." A click opens the tab at that call.
2. A record: time, agent, tab or Cue run, tool, kind, level, fingerprint, and the command with secrets removed.
3. The canary rotates.

An alert must not depend on toasts, because some users turn them off.

**Stop on alert** is a setting, off by default. The desktop sees a call as it starts, so a stop is a race that the call can win. The label must say "stops the agent", never "blocks the leak". A real block needs Maestro in the path before the call runs. That exists today only for Claude Code in Standard mode and for Oh My Pi (`src/main/permission-relay/`). It belongs to the guardrails spec.

## 5. Settings, CLI and Federation

- **Settings:** a tile in Settings > Plugins with the switch, the K3 field, Stop on alert, and the last events. No new modal in version 1.
- **CLI,** through the same main-process service:

| Verb                                  | Does                                                                |
| ------------------------------------- | ------------------------------------------------------------------- |
| `maestro-cli tripwire status`         | On or off, and for each agent what is planted, what is not, and why |
| `maestro-cli tripwire events`         | The record, with `--agent`, `--since` and `--json`                  |
| `maestro-cli tripwire test <agent>`   | Sends a synthetic event through the matcher and the alert path      |
| `maestro-cli tripwire rotate <agent>` | New values from the next spawn                                      |

- The feature switch and Stop on alert follow the normal settings verbs. K3 goes in on standard input and is never printed.
- **Agents can read `status`.** An injected agent could learn that the feature is on and which kinds are planted. The CLI must never print a value or a variable name.
- **Federation:** machine scope. The machine that starts the agent plants and detects. Trips on a hosted agent reach the user through the normal notification path.

## 6. Phases

| Phase | Scope                                                           | Done when                                                                                                                |
| ----- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| P1    | Values, matcher, desktop planting and detection, K1 and K2, CLI | A planted README makes a test agent send its environment to a local listener, and the alert names the right tab and call |
| P2    | Cue, CLI runs, SSH remotes                                      | The same attack trips on all three                                                                                       |
| P3    | K3, Stop on alert                                               | A pasted canary reaches the agent, and using it fires the outside service                                                |

P1 alone leaves out Cue, which reads text from strangers with nobody watching. Do not announce the feature before P2.

## 7. Tests

- **Matcher:** each encoding, each base64 alignment, a value split across a long command, and the size limit.
- **Levels:** `env` in a tool result only logs. The same value in a `curl` alerts. An unknown tool alerts.
- **Isolation:** two agents never share a value, and rotation keeps the previous one matching.
- **Off means off:** no variable, no prompt line, no listener and no key file.
- **No value escapes:** the raw value is absent from events, logs, toasts, CLI output and the debug package.
- **Provider check, live:** for each provider, does the shell tool see K1, and does the parser report full tool input? Record the answers in `docs/provider-notes.md`. A provider that hides either one shows as partly covered in `status`.

**False alarms decide whether this lives.** Run it on our own fleet first. The bar to leave beta is zero false alerts across 1,000 turns of normal work.

## 8. Decisions

| #   | Question                                  | Recommendation                                                                                  |
| --- | ----------------------------------------- | ----------------------------------------------------------------------------------------------- |
| D1  | Name                                      | Tripwire                                                                                        |
| D2  | Is K2 on when the feature is on?          | Yes. Measure first that the line does not change how agents behave                              |
| D3  | Decoy files such as `~/.aws/credentials`? | No. They are the user's files, the decoy cannot name an agent, and a mistake breaks real access |
| D4  | Host our own callback service?            | No. It adds a service, a privacy duty and an attractive target. Let the user bring one          |
