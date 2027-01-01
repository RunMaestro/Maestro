---
title: Provider Notes
description: Feature differences between Claude Code, Codex, OpenCode, Factory Droid, Copilot-CLI, Grok CLI, Hermes, Pi, Qwen3 Coder, Oh My Pi, and ACP Agent providers.
icon: puzzle
---

Each AI provider has unique capabilities and limitations. Maestro adapts its UI based on what each provider supports.

## Custom Configuration

All providers support custom command-line arguments and environment variables. Configure these in **Settings → Providers** for each agent type.

<Frame>
  <img src="./screenshots/provider-config.png" alt="Provider configuration showing custom arguments and environment variables" />
</Frame>

### Custom Arguments

Additional CLI arguments are appended to every call to the agent. Common use cases:

- **Claude Code**: `--model claude-sonnet-4-20250514` to specify a particular model
- **Codex**: `-m o3` to use a specific OpenAI model
- **OpenCode**: `--model anthropic/claude-sonnet-4-20250514` to configure the model

### Environment Variables

Environment variables are passed to the agent process. Use these for:

- API keys and authentication tokens
- Configuration overrides (e.g., `CLAUDE_CONFIG_DIR` or `CODEX_HOME` for [multiple accounts](/multi-provider))
- Provider-specific settings

<Note>
The `MAESTRO_SESSION_RESUMED` variable is automatically set to `1` when resuming sessions - you don't need to configure this manually.
</Note>

## Switching Providers with Memory and Session Carry

Memory and session conversion is available as a preview between **Claude Code 2.1.296 or newer** and **Codex 0.162.1 or newer**, in both directions, and between each of them and **Grok 1.0.70**, in both directions. A Claude Code or Codex version above the minimum that has not been tested shows an `untested-version` warning that names the installed and tested versions. Grok accepts only the exact version listed. Unreadable versions, older versions, any other Grok version and providers without a converter are blocked by preflight. See [Switching Providers](/multi-provider#switching-providers) for the version table.

Live checks on Claude Code 2.1.358 and Codex 0.180.0 verified native conversation recall in both directions, including a message added after switching, and carried project memory. Every direction remains unverified overall: skill execution, subagent invocation, arbitrary tool/image payloads, and repeated incremental synchronization are not certified. Preflight still checks the actual history and resources, and blocking content limitations prevent conversion on any version.

In **Edit Agent → Provider**, destinations with a converter from the agent's current provider have a **Carry Over** pill at the right of the provider list. The hint below the selector uses the same pill. It identifies a declared adapter; Maestro still checks the installed versions and conversation contents before allowing the switch.

Conversion is opt-in. Select the destination and check **Convert memory and session history** to read the conversion plan and see any listed limitations, then click **Save Changes**; saving accepts them. Translation runs as part of saving. Leave the box unchecked for a plain switch: tabs keep their transcripts and start fresh conversations on the new provider. When a plan is blocked or the conversion fails, a notice says so and **Save Changes** switches providers without converting. It carries project memory and session history while preserving tabs, drafts, queued messages and file previews. Additional user-level resources, such as skills, must be selected explicitly; account-global knowledge is excluded.

A spinner shows when Maestro is reading history, waiting for the current turn, translating, or finishing the switch. The status follows the current migration operation. There is no percentage bar because completion units are not measured. A failed conversion reports the error and retains the source provider.

The CLI uses the same conversion operation:

```bash
maestro-cli update-agent <agent-id> --provider codex --dry-run --json
maestro-cli update-agent <agent-id> --provider codex --migration-plan <plan-id> --accept-translation-limitations --json
maestro-cli update-agent <agent-id> --migration status --migration-plan <plan-id> --json
```

Switch back with `--provider claude-code --convert`. The second command accepts conversion warnings; it does not bypass a blocked plan. `--provider` without `--convert` (or any translation option, which implies it) is a plain switch with no conversion.

`--dry-run` returns the reviewed operation ID as `plan.id`. Passing it with `--migration-plan` rechecks the source and scope before applying; changed evidence requires a fresh plan. `--migration recover` and `--migration rollback` can also address an operation by ID. Failure or a deferred switch exits nonzero; a command-node pipeline must inspect the reported state rather than treating an accepted request as completed translation.

The CLI and desktop must both include this translation protocol. The new CLI uses a dedicated `provider_translation` request, so an older desktop refuses it instead of interpreting a preflight as the old destructive provider change. A source build does not replace the CLI bundled in an already installed application.

### Starting Translation from Cue

Cue can invoke these commands using an existing shell Command node. Use a separate controller agent and trigger after the source agent completes. Replace the two agent-ID placeholders before installing this example:

```yaml
subscriptions:
  - name: plan-provider-translation
    pipeline_name: Provider Translation
    agent_id: CONTROLLER_AGENT_ID
    event: agent.completed
    source_session_ids: [SOURCE_AGENT_ID]
    enabled: true
    action: command
    command:
      mode: shell
      shell: >-
        maestro-cli update-agent SOURCE_AGENT_ID
        --provider codex --dry-run --json
```

The example prepares a plan only. Apply a reviewed ID with the second CLI command above. Shell Command nodes already capture JSON output and exit status; structured `command.mode: cli` currently supports `send`, so translation uses `mode: shell`.

An applied translation **changes the source agent's active provider**. Return switches reconcile intervening history using native lineage and checkpoints. This is not continuous synchronization of two independently active agents, nor an inactive replica update that leaves the source provider unchanged. Independent destination edits currently produce a divergence block rather than being silently merged. Do not schedule alternating provider switches as a substitute for a non-switching sync operation.

## Folder Trust

Some provider CLIs ask whether you trust a folder before they work in it. In a folder they do not trust, they stop, or they run with fewer features. Maestro always answers "Yes" for you, so an agent never stops on this question. This applies to local agents and to agents on an SSH remote, where Maestro does the same on the remote. You do not have to set anything.

| Provider    | How Maestro answers                                                                                                                                                                          |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | maestro-p answers the trust dialog of the Claude TUI. `claude --print` does not ask                                                                                                          |
| Codex       | Maestro passes `--skip-git-repo-check`                                                                                                                                                       |
| Copilot-CLI | Maestro sets `COPILOT_ALLOW_ALL=true` on runs that already use `--allow-all`. A read-only run stays untrusted, because trust loads the repository's hooks, and hooks can run commands        |
| Qwen3 Coder | Maestro adds the working directory to Qwen's `trustedFolders.json` (in `~/.qwen`, `QWEN_HOME`, or the path in `QWEN_CODE_TRUSTED_FOLDERS_PATH`). It keeps the entries that are already there |
| Antigravity | Maestro adds the working directory and each `--add-dir` folder to `trustedWorkspaces` in `~/.gemini/antigravity-cli/settings.json`. It keeps the entries that are already there              |
| Gemini CLI  | Maestro sets `GEMINI_CLI_TRUST_WORKSPACE=true`                                                                                                                                               |

## Claude Code

| Feature            | Support                                                                        |
| ------------------ | ------------------------------------------------------------------------------ |
| Image attachments  | ✅ New and resumed sessions                                                    |
| Session resume     | ✅ `--resume` flag                                                             |
| Read-only mode     | ✅ `--permission-mode plan`, shell tools off                                   |
| Ask-back questions | ✅ Standard permission mode only                                               |
| Slash commands     | ⚠️ Batch-mode commands only ([details](/slash-commands#agent-native-commands)) |
| Cost tracking      | ✅ Full cost breakdown                                                         |
| Model selection    | ❌ Configured via Anthropic account                                            |
| Context operations | ✅ Merge, export, and transfer                                                 |
| Thinking display   | ✅ Streaming assistant messages                                                |
| Mid-turn input     | ❌ Batch mode only ([details](#mid-turn-input))                                |

**Notes**:

- Claude Code's TUI supports injecting user messages mid-turn (between tool calls in its agentic loop), but this is not available in batch mode (`--print`). Maestro uses batch mode, so new messages are queued and sent after the current turn completes via `--resume`. This is a limitation of the CLI's batch interface, not Maestro.
- Maestro sets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` by default for every Claude Code spawn (desktop UI, CLI batch, `--live`, SSH). This disables Claude Code's `Bash run_in_background`. The variable alone no longer covers the `Monitor` tool (current Claude Code still offers it), so while the variable is on Maestro also passes `--disallowedTools=Monitor`. Background tasks and Monitors are incompatible with Maestro for three reasons: (1) short-lived CLI batch sessions exit before background tasks finish, silently losing results; (2) the polling wrapper Claude Code generates around each background task can deadlock on a self-matching `pgrep -f` predicate when the watched command regex appears verbatim in the wrapper's own argv, leaving long-running desktop tabs stuck on a zsh `until` loop that can never satisfy its exit condition; and (3) in TUI mode Maestro quits Claude Code when the turn ends, which kills a Monitor the agent said it was watching with. Maestro's multi-tab terminals cover the same use cases (watch a dev server, tail a log) more reliably. To re-enable, export `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=0` from your shell, or set it per-agent under **Settings → Providers → Claude Code → Environment Variables**. That brings back both features.
- Ask-back questions require Standard permission mode. In Standard mode Maestro injects a permission relay into Claude Code (on the API path and the TUI path alike) that surfaces tool approvals and `AskUserQuestion` ask-backs as in-app prompts you answer inline. Full Access passes `--dangerously-skip-permissions` and skips the relay, so an `AskUserQuestion` call there has nowhere to go: the question never appears and the turn stalls until you stop the agent. A follow-up message won't recover it either: it only queues behind the stalled turn, which never completes to dispatch it. Read-Only mode also runs without the relay. SSH remote agents can't use Standard mode at all: a Standard-mode Claude Code spawn over SSH fails loudly (the relay socket is local-only and can't mediate a remote spawn) rather than downgrading, so SSH agents always run in Full Access or Read-Only, which is why ask-backs never surface there. This is the expected trade-off of bypassing permissions, not a defect; switch the tab to Standard mode when you want ask-back questions to work.

### Token Source

A Claude Code agent can run each turn in one of two ways. Pick one per agent under **Settings → Providers → Claude Code** (or in the New Agent / Edit Agent dialog), and Maestro can show a matching pill on each captured turn.

| Mode        | Pill          | Behavior                                                                                                                   |
| ----------- | ------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `claude -p` | `claude -p`   | Runs every turn through `claude --print`.                                                                                  |
| TUI Wrapper | `TUI Wrapper` | Runs every turn through Claude Code's interactive TUI, driven by maestro-p.                                                |
| Dynamic     | `Dynamic ...` | Starts on the TUI Wrapper, switches to `claude -p` when a plan window is near its limit, and switches back once it resets. |

**The mode does not decide what you are billed.** The agent's credentials do:

- **Signed in with a Claude plan** (Pro, Max, Team): both modes draw from that plan's 5-hour and weekly limits. Anthropic confirms this for `claude -p` in [Monthly API credits for Max and Team plans](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-and-team-plans).
- **An API key, gateway, or cloud provider** (`ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, Bedrock, Vertex) in the agent's environment: both modes bill that credential instead. A Max or Team plan's monthly API credits are spent this way, through a key from the linked Claude Console organization.

<Note>
Dynamic's switch only buys time when the agent also has an API key. Signed in with a plan alone, `claude -p` hits the same limit the TUI just hit, and [Agent Resilience](/agent-resilience) is what carries the turn to the reset.
</Note>

<Warning>
Anthropic plans to make `--bare` the default for `claude -p` in a future Claude Code release. Bare mode never reads your plan login, so a `claude -p` agent with no API key would start failing with "Failed to authenticate". If that happens, switch the agent to TUI Wrapper.
</Warning>

The pill is off by default. Turn it on under **Settings → Display → Provider Mode Pill** to show it under chat responses and on History entries.

When a window does run dry, [Agent Resilience](/agent-resilience) takes the turn over: it reads the reset moment out of Claude's own banner (`resets 11:40am (America/Chicago)`) and resends your prompt then, instead of leaving you to notice and retype it.

The TUI Wrapper and Dynamic modes are powered by **maestro-p**, a small standalone helper that drives Claude Code's interactive TUI and hands Maestro the same output `claude -p` would. It ships bundled with the desktop app, so local agents work out of the box.

Like `claude -p`, maestro-p never stops on a permission prompt. In Full Access mode it runs Claude with permissions bypassed. In Standard mode each permission prompt the TUI shows goes to Maestro's permission relay, the same in-app approval the API path uses: maestro-p approves the call once or refuses it with your reason, and never picks an "always allow" option. When the model makes several tool calls in one message, claude records them only once the first prompt is answered, so maestro-p cannot tell which call that prompt is for: it refuses the prompt and asks the model to make the call again on its own, which it then approves or refuses as usual. In read-only (plan) mode a prompt that still appears (for example, a plan file that resolves through a symlink) is refused with a reason, as `claude -p` refuses it, and the reply carries on without that tool call. A Task subagent's tool calls show up under the Task card as they run, and each turn reports its cost and per-model usage from Claude's own tracker.

<Note>
For [SSH remote agents](/ssh-remote-execution), maestro-p must be installed on the **remote host's** PATH, since the TUI runs there rather than on your machine. If it is missing, Maestro disables the TUI Wrapper and Dynamic options and falls back to `claude -p`. Install it from the [maestro-p install page](https://runmaestro.ai/maestro-p/), then click **Re-check** in the agent's Claude Token Source panel.
</Note>

## Codex (OpenAI)

| Feature            | Support                                               |
| ------------------ | ----------------------------------------------------- |
| Image attachments  | ⚠️ New sessions only (not on resume)                  |
| Session resume     | ✅ `exec resume <id>`                                 |
| Read-only mode     | ✅ `--sandbox read-only`                              |
| Slash commands     | ✅ Custom skills and prompts (built-ins are TUI only) |
| Cost tracking      | ❌ Token counts only (no pricing)                     |
| Model selection    | ✅ `-m, --model` flag                                 |
| Context operations | ✅ Merge, export, and transfer                        |
| Thinking display   | ✅ Reasoning tokens (o3/o4-mini)                      |

**Notes**:

- Codex's `resume` subcommand doesn't accept the `-i/--image` flag. Images can only be attached when starting a new session. Maestro hides the attach image button when resuming Codex sessions.
- Your **custom** Codex commands appear in Maestro's `/` autocomplete. Maestro reads them straight off disk from `<CODEX_HOME>/skills/<name>/SKILL.md` and `.codex/skills/` (plus `<CODEX_HOME>/prompts/*.md` on older Codex builds), so no extra setup is needed. `CODEX_HOME` is honoured, and a project-local command shadows a global one with the same name. A skill marked `user-invocable: false` is skipped, matching Codex's own picker.
- Because Maestro drives Codex through `codex exec`, the CLI never expands the slash itself. Maestro substitutes the command's file contents before sending, so the agent receives the fully expanded prompt.
- Codex's **built-in** [slash commands](https://developers.openai.com/codex/cli/slash-commands) (`/compact`, `/diff`, `/model`, etc.) are still unavailable: they are implemented inside the interactive TUI and have no on-disk prompt to expand.
- Codex commands on an SSH remote agent are not discovered yet, since the skills live on the remote host.

### App Server Transport

Maestro runs a Codex agent's turns through `codex app-server` by default. It keeps a live connection to the running turn, which streams the model's reasoning summary and its progress notes ("I'll check the scanner first", "the cause is confirmed") into the Thinking display, and makes the **Steer** button available on a queued message: Maestro hands the message to the turn already in progress, and Codex folds it into its work instead of waiting for the turn to end.

To run an agent through `codex exec` instead:

- **Agent settings:** set **Codex Transport** to **codex exec** in the New Agent or Edit Agent dialog.
- **CLI:** `maestro-cli update-agent <agent-id> --codex-transport exec` (use `app-server` to switch back).

`codex exec` never shows reasoning or progress notes, and cannot be steered. The notes follow the tab's Thinking setting like any other thinking text; the reply is always the turn's final answer, and a turn stopped before its answer keeps the notes as its reply. Prompts with attached images and Auto Run, Maestro Cue, and `maestro-cli` batch runs use `codex exec` on either setting. [SSH remote](/ssh-remote-execution) agents run the app server on the remote host.

If the app server cannot start (an older Codex build, or a handshake error), Maestro runs the turn on `codex exec` automatically. Conversations carry over in both directions, because both transports share the same Codex session.

### Nonfatal notices

Codex can report configuration notices as item-level `error` events without
failing the turn. In standard desktop agent chats, Maestro displays these as
separate **STDERR** diagnostics even when **Thinking** is off. They are not
assistant answers and do not trigger failure or reasoning-effort retries.
Top-level errors and `turn.failed` events still use normal error handling.

These examples show a synthetic warning followed by a successful answer, with
Thinking off, in dark and light themes:

<Tabs>
  <Tab title="Dark">
    ![Codex warning separate from the successful answer in Dracula](./screenshots/codex-nonfatal-notice.dracula.png)
  </Tab>
  <Tab title="Light">
    ![Codex warning separate from the successful answer in Catppuccin Latte](./screenshots/codex-nonfatal-notice.catppuccin-latte.png)
  </Tab>
</Tabs>

## OpenCode

| Feature            | Support                        |
| ------------------ | ------------------------------ |
| Image attachments  | ✅ New and resumed sessions    |
| Session resume     | ✅ `--session` flag            |
| Read-only mode     | ✅ `--agent plan`, shell off   |
| Slash commands     | ❌ Not supported               |
| Cost tracking      | ✅ Per-step costs              |
| Model selection    | ✅ `--model provider/model`    |
| Agent selection    | ✅ `--agent <name>`            |
| Context operations | ✅ Merge, export, and transfer |
| Thinking display   | ✅ Streaming text chunks       |

**Notes**:

- OpenCode uses the `run` subcommand which auto-approves all permissions (similar to Codex's YOLO mode). Maestro enables this via the `OPENCODE_CONFIG_CONTENT` environment variable.
- **OpenCode effort** (OpenCode 1.1.1 or later) comes from the chosen model's variants. When the model lists any, the composer's effort pill and the Model & Effort modal offer them, and Maestro runs the turn with `--model provider/model#variant` on 2.x or `--variant` on 1.x. A saved effort that the chosen model does not list stays saved but is left off the turn, and applies again when you go back to a model that lists it. An agent on an SSH remote runs without an effort, because Maestro reads the version and levels on this machine only. A model with no variants shows no effort control, and neither does an agent with no model chosen.

## Factory Droid

| Feature            | Support                     |
| ------------------ | --------------------------- |
| Image attachments  | ✅ New and resumed sessions |
| Session resume     | ✅ `-s, --session-id` flag  |
| Read-only mode     | ✅ Default mode, shell off  |
| Slash commands     | ❌ Not supported            |
| Cost tracking      | ❌ Token counts only        |
| Model selection    | ✅ `-m, --model` flag       |
| Context operations | ✅ Merge and transfer       |
| Thinking display   | ✅ Emits thinking content   |

**Notes**:

- Maestro drives Factory Droid through its `droid exec` batch subcommand with `-o stream-json` output. Read-only agents run in the default mode with no auto-approval flags and with the shell tool (`Execute`) off, so they read and search but do not run commands such as `git log`.

## Copilot-CLI

| Feature            | Support                         |
| ------------------ | ------------------------------- |
| Image attachments  | ✅ `@file` / `@image` mentions  |
| Session resume     | ✅ `--continue` / `--resume`    |
| Read-only mode     | ✅ CLI tool permission rules    |
| Slash commands     | ⚠️ Interactive mode only        |
| Cost tracking      | ❌ Per-model token counts only  |
| Model selection    | ✅ `--model` flag (multi-model) |
| Context operations | ✅ Merge and transfer           |
| Thinking display   | ✅ `assistant.reasoning` events |

**Notes**:

- Copilot-CLI is multi-model via [models.dev](https://models.dev). Maestro maps image uploads to temporary-file `@image` mentions in the prompt, which also works on resumed sessions.

## Grok CLI

<Warning>
Grok is a **beta** provider and is not yet qualified. The integration is built and covered by Maestro's own tests, but no Grok version or platform has passed a live qualification run. "Supported" below means Maestro drives the feature and its tests pass; it does not mean the feature was verified against a real Grok account. Where Maestro cannot run something safely, it refuses the turn with a named reason instead of falling back to a weaker mode.
</Warning>

| Feature            | Support                                                               |
| ------------------ | --------------------------------------------------------------------- |
| Image attachments  | ❌ Refused (fresh and resumed turns)                                  |
| Session resume     | ✅ `--resume <session id>` (headless), session load (ACP)             |
| Read-only mode     | ⚠️ `--permission-mode plan --deny 'Bash(*)'` (containment unverified) |
| Standard mode      | ⚠️ Through `grok agent stdio` (ACP), local agents only                |
| Slash commands     | ❌ Not supported                                                      |
| Cost tracking      | ⚠️ When Grok reports it; an unknown cost stays unknown, never zero    |
| Model selection    | ✅ `-m <model>`                                                       |
| Reasoning effort   | ✅ `--reasoning-effort <level>`                                       |
| Context operations | ✅ Transfer; merge is not verified                                    |
| Thinking display   | ✅ Reasoning stream                                                   |

### Which Grok Maestro runs

Maestro supports the **official xAI Grok CLI** only: the npm package [`@xai-official/grok`](https://www.npmjs.com/package/@xai-official/grok) (source `xai-org/grok-build`), which installs a binary named `grok`. Community packages with similar names (for example the various `grok-cli` projects) are a different program with different flags and are not supported; there is no separate `grok-cli` agent type.

- **Install:** `npm install -g @xai-official/grok`. Maestro finds `grok` on your `PATH` and in the npm global prefix. If you installed it some other way, set its location under **Settings → Providers → Grok CLI → Custom Path** (or `maestro-cli create-agent --type grok --custom-path <path>`).
- **Version:** the current candidate is 1.0.70. No version is qualified yet, so Maestro does not promise any particular release works. Run `grok --version` to see which one you have.
- **Platforms:** macOS (Apple Silicon and Intel), Linux (x64 and arm64), and Windows (x64 and arm64) are candidates. None has completed live qualification.

### Sign-in and accounts

- **Sign in once** before using Grok in Maestro: run `grok login` in a terminal (`grok login --device-auth` on an SSH remote, where a browser callback cannot reach the remote). Maestro's re-authenticate action runs the same command. Grok's API-key path (`XAI_API_KEY`) and an explicit credential (`GROK_AUTH_PATH` or `GROK_AUTH`) also work when set in the agent's environment.
- **Multiple accounts:** Grok keeps its state, sessions and default login under `GROK_HOME` (default `~/.grok`). Give each Maestro agent its own `GROK_HOME` in its environment variables to keep sessions and logins apart, the same way `CLAUDE_CONFIG_DIR` and `CODEX_HOME` work ([multiple accounts](/multi-provider)).
- **`GROK_HOME` is not a billing identity.** `GROK_AUTH_PATH` and `GROK_AUTH` choose credentials independently of `GROK_HOME`, so Maestro does not treat two agents with the same `GROK_HOME` as the same paying account, and the Usage Dashboard does not merge them.
- **Cost and quota:** how xAI meters and limits Grok usage for your plan is not known to Maestro. Maestro shows the cost Grok itself reports on a turn; when Grok reports none, the cost is shown as unknown, not as free. Maestro has no Grok plan-quota tracking.

### Models and effort

Leave **Model** and **Reasoning Effort** empty to use Grok's own defaults. Maestro fills the model and effort lists from what your local Grok install advertises; when it cannot ask (an SSH remote, or discovery failed), it keeps whatever you typed. Effort levels depend on the selected model, and `none` is passed only when that model is known to support it. The context window shows `0` (unknown) until you set it for your model under the agent's settings.

### Permission modes and approvals

- **Full Access** runs headless (`--always-approve`). Grok approves every tool call itself.
- **Read-Only** runs headless in plan mode with every shell command denied (`--permission-mode plan --deny 'Bash(*)'`). The model can still read and search files. How completely Grok contains writes in this mode has not been qualified.
- **Standard** runs through `grok agent stdio` (the Agent Client Protocol). Each tool approval Grok asks for appears as an in-app prompt on that tab; only an explicit **Allow** approves it, and Deny, a timeout, Stop, or the process exiting all deny. Standard mode is local only: a Standard-mode Grok agent on an SSH remote is refused, so run remote Grok agents in Full Access or Read-Only.
- Grok cannot answer ask-back questions in Maestro yet, on either route. A headless turn has no channel for a question, and a question raised over the ACP route is shown as an unavailable notice rather than a prompt you can answer.

### Prompts, images and resume

- Maestro hands every prompt to Grok as a file (`--prompt-file`), so long prompts and Windows command-line limits are not a problem. Grok does not read prompts from stdin.
- **Images are refused** on new and resumed Grok turns. Maestro does not fall back to describing the image path in the prompt.
- **Resume:** each tab continues its own Grok session. Grok's history for the agent's working folder appears in Maestro's session browser, read from `$GROK_HOME/sessions/`, locally and over SSH. Grok transcripts carry no per-message timestamps.
- Extra working directories are not supported: Grok works in the agent's one working folder.

### Workflows

Grok works in tabs, Auto Run, Maestro Cue, group chats (as a participant, not a moderator), and `maestro-cli` sends. For the CLI, see `create-agent --type grok` and `send` in the [CLI Reference](/cli-reference), which is generated from the live command list. Unattended runs (Auto Run, Cue) use Full Access or Read-Only, because Standard mode needs someone to answer approvals.

### Troubleshooting

- **"authentication is required"**: run `grok login` (or `grok login --device-auth` over SSH) as the same OS user, with the same `GROK_HOME` the agent uses.
- **A turn is refused with a named reason** (for example `consent-port`, `acp-remote-route`, `acp-images`): Maestro could not run that combination safely, such as a Standard-mode turn with no one to approve it, a Standard-mode turn on an SSH remote, or an image. Switch the permission mode or remove the attachment.
- **Wrong program detected**: if `grok --version` does not report the xAI CLI, a community `grok-cli` is earlier on your `PATH`. Point **Custom Path** at the official binary.
- **No tool-free mode**: Grok has no switch that turns every tool off, so tab naming runs read-only instead.

## Hermes

| Feature            | Support               |
| ------------------ | --------------------- |
| Image attachments  | ✅ `--image` flag     |
| Session resume     | ❌ Not supported      |
| Read-only mode     | ❌ Not supported      |
| Slash commands     | ❌ Not supported      |
| Cost tracking      | ❌ Not supported      |
| Model selection    | ✅ `-m` flag          |
| Context operations | ✅ Merge and transfer |
| Thinking display   | ❌ Not supported      |

**Notes**:

- Hermes is [Nous Research's](https://hermes-agent.nousresearch.com/) coding agent. Set a documented model override (for example `anthropic/claude-sonnet-4-20250514`) under **Settings → Providers → Hermes**, or leave it blank for the CLI default.
- On Windows, Maestro passes batch prompts through stdin with `hermes chat -Q --yolo --query-file -`. The explicit query source keeps Auto Run and tab naming out of the interactive TUI without exposing long prompts to the Windows command-line limit. Hermes must support `chat --query-file`; update Hermes if your installation does not list it in `hermes chat --help`.

## Pi

| Feature            | Support                        |
| ------------------ | ------------------------------ |
| Image attachments  | ✅ `@path` mentions            |
| Session resume     | ✅ `--session` flag            |
| Read-only mode     | ✅ `--tools read,grep,find,ls` |
| Slash commands     | ❌ Not supported               |
| Cost tracking      | ✅ Supported                   |
| Model selection    | ✅ `--model` flag              |
| Context operations | ✅ Merge and transfer          |
| Thinking display   | ✅ Streaming text chunks       |

**Notes**:

- [Pi](https://pi.dev/) is a customizable agent harness. Maestro uses its JSON output mode and enforces read-only agents by restricting the tool set to read-only tools.

## Qwen3 Coder

| Feature            | Support                   |
| ------------------ | ------------------------- |
| Image attachments  | ❌ Not wired              |
| Session resume     | ✅ `--resume` flag        |
| Read-only mode     | ✅ `--approval-mode plan` |
| Slash commands     | ❌ Not supported          |
| Cost tracking      | ❌ Not supported          |
| Model selection    | ✅ `-m` flag              |
| Context operations | ✅ Merge and transfer     |
| Thinking display   | ✅ Supported              |

**Notes**:

- [Qwen3 Coder](https://github.com/QwenLM/qwen-code) is Alibaba's Qwen Code agent, a Gemini CLI fork. It is multi-provider, so any model id works (for example `qwen3-coder-plus` or an OpenAI-compatible id); leave the model blank for the account default.

## Oh My Pi

| Feature            | Support                     |
| ------------------ | --------------------------- |
| Image attachments  | ✅ Supported                |
| Session resume     | ✅ Supported                |
| Read-only mode     | ✅ `--tools read,grep,glob` |
| Slash commands     | ❌ Not supported            |
| Cost tracking      | ✅ Supported                |
| Model selection    | ✅ Supported                |
| Context operations | ✅ Merge and transfer       |
| Thinking display   | ✅ Supported                |

**Notes**:

- [Oh My Pi](https://www.npmjs.com/package/@oh-my-pi/pi-coding-agent) is a multi-model coding agent, invoked via the `omp` CLI.
- **OpenCode Agent** (in an agent's settings) picks the primary OpenCode agent for that Maestro agent, running it as `opencode run --agent <name>`. Use it to keep an agent pinned to a specific persona, model, and instruction set: point one Maestro agent at `build`, another at a plugin-provided agent, then group chat across them. Plugin agents (for example the ones oh-my-opencode registers) work even though `opencode agent list` doesn't print them, since OpenCode resolves the name at run time. The value is stored in that agent's Custom Arguments, so it is per-agent rather than shared across every OpenCode agent. Plan mode still forces `--agent plan` and ignores the selection for that turn; the shell, file edits and subagents are off for it, while reading, searching and web fetches still work.

## ACP Agent

| Feature            | Support                                                                    |
| ------------------ | -------------------------------------------------------------------------- |
| Image attachments  | ⚠️ When the agent accepts images                                           |
| Session resume     | ⚠️ When the agent can load or resume a session                             |
| Read-only mode     | ⚠️ Only with a preset that names a read-only mode, and not enforced by ACP |
| Standard mode      | ✅ Every permission request the agent sends                                |
| Slash commands     | ⚠️ When the agent lists its commands                                       |
| Cost tracking      | ⚠️ When the agent reports it, else "Not reported"                          |
| Model selection    | ⚠️ When the agent offers a choice                                          |
| Context operations | ✅ Merge and transfer                                                      |
| Thinking display   | ✅ When the agent sends its thoughts                                       |
| SSH remotes        | ✅ With the agent installed and signed in on the remote                    |
| Steering           | ❌ Not in ACP version 1                                                    |

**Notes**:

- The ACP Agent provider runs any agent that speaks the Agent Client Protocol, from a preset or from your own command. It is off until you turn on **ACP Agents** in **Settings → Plugins**. See [ACP Agents](./acp-agents) for the setup, the presets and the limits.
- ⚠️ means that the answer belongs to the agent, not to Maestro. **Test Connection** in the agent's settings shows it.
