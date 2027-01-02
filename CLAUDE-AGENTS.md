# CLAUDE-AGENTS.md

Agent support documentation for the Maestro codebase. For the main guide, see [[CLAUDE.md]]. For detailed integration instructions, see [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md).

## Supported Agents

| ID              | Name            | Status     | Notes                                                                                                                                                                                                                                                                |
| --------------- | --------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-code`   | Claude Code     | **Active** | Primary agent, `--print --verbose --output-format stream-json`                                                                                                                                                                                                       |
| `codex`         | Codex           | **Active** | Full support, `--json`, YOLO mode default                                                                                                                                                                                                                            |
| `opencode`      | OpenCode        | **Beta**   | Multi-provider support (75+ LLMs), SQLite `opencode.db` session storage with JSON fallback                                                                                                                                                                           |
| `kilo`          | Kilo            | **Beta**   | Fork of OpenCode: same `run --format json` CLI, JSONL events, and storage layout under `~/.local/share/kilo` / `kilo.db`                                                                                                                                             |
| `factory-droid` | Factory Droid   | **Beta**   | Factory's AI coding assistant, `-o stream-json`                                                                                                                                                                                                                      |
| `copilot-cli`   | Copilot-CLI     | **Beta**   | `-p/--prompt`, `--output-format json`, `--resume`, `@image` mentions, permission filters, reasoning stream, models.dev model picker                                                                                                                                  |
| `grok`          | Grok CLI        | **Beta**   | Official `@xai-official/grok`; headless `--prompt-file` + `streaming-json` for full-access/read-only, `grok agent stdio` (ACP) for standard permission; no version qualified yet                                                                                     |
| `acp`           | ACP Agent       | **Beta**   | Any agent that speaks the Agent Client Protocol, started by a command the user supplies. Behind the `acpAgents` Encore Feature, off by default. Always native, no CLI turn. Capabilities are negotiated per agent; presets are data. User page: `docs/acp-agents.md` |
| `antigravity`   | Antigravity CLI | **Beta**   | `agy -p`, `--output-format stream-json`, `--conversation <id>`, `--model` / `--effort`, 30m `--print-timeout`, `--settings` read-only, `--add-dir`, stdin input, thinking, exit codes, and History from its SQLite stores, images by path                            |
| `qwen3-coder`   | Qwen3 Coder     | **Beta**   | Gemini CLI fork, stream-json headless interface, `--resume`                                                                                                                                                                                                          |
| `hermes`        | Hermes          | **Beta**   | Nous Research's coding agent                                                                                                                                                                                                                                         |
| `pi`            | Pi              | **Beta**   | Bring-your-own agent harness                                                                                                                                                                                                                                         |
| `omp`           | Oh My Pi        | **Beta**   | Multi-model coding agent; prompt must be a positional arg, never stdin                                                                                                                                                                                               |
| `terminal`      | Terminal        | Internal   | Hidden from UI, used for shell sessions                                                                                                                                                                                                                              |
| `gemini-cli`    | Gemini CLI      | Hidden     | Back-compat only: `hidden: true` in definitions, picker entry `null`, placeholder capabilities. Superseded by `antigravity`; not pickable                                                                                                                            |

## Native control transports

The CLI/PTY transport is the default for every provider except Codex, whose interactive turns run on `codex app-server` unless the agent sets `codexTransport: exec`. Claude Code, Copilot-CLI, Hermes and Antigravity (SDK or gateway), Grok, Qwen3 Coder and Factory Droid (ACP), and Pi and Oh My Pi (JSON-RPC) can opt into native control per agent, on this machine only. The ACP Agent (`acp`) is always native, has no CLI transport to fall back to, and also runs on SSH remotes. OpenCode has a server transport behind an Encore Feature. Steering and approvals differ by transport. See [Native Harness Control](docs/agent-guides/NATIVE-HARNESS-CONTROL.md) for the support matrix, ownership rules, runtime requirements, and live-verification status.

The generic provider for any ACP agent (id `acp`) is behind the `acpAgents` Encore Feature (`providerDisabledReason()` in `src/shared/providerEncoreGate.ts`). For when a new agent needs its own provider and when an ACP preset is enough, see [Protocol Providers](PROVIDER-SUPPORT.md#protocol-providers).

## Agent Capabilities

Each agent declares capabilities that control what the UI offers and how a turn is delivered. `AgentCapabilities` and `DEFAULT_CAPABILITIES` live in `src/shared/types.ts`; the values per agent are in `src/shared/maestro-lib/providers/capabilities.ts` (`src/main/agents/capabilities.ts` only re-exports it). For the files that read each field and what breaks when a value is wrong, see the [Capability Reference](PROVIDER-SUPPORT.md#capability-reference).

| Capability                       | Description                                                      | What reads it                                                             |
| -------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `supportsResume`                 | Can resume previous conversations                                | Goal-run handoff notes, maestro-lib resumed turns (tabs use `resumeArgs`) |
| `supportsReadOnlyMode`           | Has a plan or read-only mode                                     | Composer permission control                                               |
| `supportsStandardPermissionMode` | A live approval relay works on at least one transport (optional) | Standard in the permission control                                        |
| `supportsJsonOutput`             | Emits structured JSON                                            | Feedback interview; CI requires a parser                                  |
| `supportsSessionId`              | Emits a provider session id                                      | Session id pill                                                           |
| `supportsImageInput`             | Accepts images                                                   | Attach image, moderator images, runtime and CLI image turns               |
| `supportsImageInputOnResume`     | Accepts images when resuming                                     | Attach image after the first turn                                         |
| `supportsSlashCommands`          | Expands its own slash commands in the mode Maestro runs          | Provider commands in autocomplete                                         |
| `supportsSessionStorage`         | Maestro can read its past sessions                               | Agent Sessions browser, closed-tab log trimming                           |
| `supportsCostTracking`           | Reports cost                                                     | Cost pill                                                                 |
| `supportsUsageStats`             | Reports token counts                                             | Context window widget                                                     |
| `supportsBatchMode`              | Runs one turn per process                                        | Whether a turn can run at all                                             |
| `requiresPromptToStart`          | Cannot start without a prompt                                    | None (no reader)                                                          |
| `supportsStreaming`              | Streams output                                                   | None (no reader)                                                          |
| `supportsResultMessages`         | Marks its final message                                          | None (no reader)                                                          |
| `supportsModelSelection`         | Has a model flag                                                 | Model field and model discovery                                           |
| `supportsStreamJsonInput`        | Reads stream-json on stdin                                       | Image delivery over stdin                                                 |
| `supportsPromptViaStdin`         | Reads the prompt from stdin                                      | Windows and long prompt delivery                                          |
| `supportsThinkingDisplay`        | Emits reasoning                                                  | Thinking toggle                                                           |
| `supportsContextMerge`           | Can receive merged context                                       | Merge and Send to Agent in the command palette                            |
| `supportsContextExport`          | Its context can be exported                                      | None (no reader)                                                          |
| `supportsWizard`                 | Gives reliable structured wizard replies                         | Inline wizard                                                             |
| `supportsGroupChatModeration`    | Can moderate a group chat                                        | Moderator choice in the modal, storage and CLI                            |
| `usesJsonLineOutput`             | Prints JSONL in batch mode                                       | CLI spawner; without it `maestro-cli` refuses the provider                |
| `usesCombinedContextWindow`      | One window for input and output                                  | None directly; must match `COMBINED_CONTEXT_AGENTS`                       |
| `supportsAppendSystemPrompt`     | Has `--append-system-prompt`                                     | System prompt by flag (else embedded in the first turn)                   |
| `supportsProjectMemory`          | Keeps a memory store Maestro can browse                          | Memory Viewer                                                             |
| `supportsAdditionalDirectories`  | CLI can grant extra directories (needs `additionalDirArgs`)      | Enforced or advisory copy for Additional Directories                      |
| `tokenSpeedMeasurement`          | `'transcript'`, `'stream'` or `'none'`                           | Token Speed on the Usage Dashboard                                        |
| `imageResumeMode`                | `'prompt-embed'` when resume rejects the image flag (optional)   | Image delivery on resume                                                  |

### Accessing Capabilities

| Context             | Function                                 | Import                                             |
| ------------------- | ---------------------------------------- | -------------------------------------------------- |
| Main process        | `hasCapability(agent, 'flagName')`       | `src/main/agents/capabilities.ts`                  |
| Renderer callbacks  | `hasCapabilityCached(agent, 'flagName')` | `src/renderer/hooks/agent/useAgentCapabilities.ts` |
| Renderer components | `useAgentCapabilities(agent)` hook       | Same file                                          |

### Display Names & Beta Classification

Centralized in `src/shared/agentMetadata.ts` (importable from any process):

- `getAgentDisplayName(agentId)` - human-readable name with fallback
- `isBetaAgent(agentId)` - beta badge check
- `getAgentLoginCommand(agentId, customPath?)` - the shell command that re-authenticates the provider
- `getAgentPickerMeta(agentId)` / `PICKABLE_AGENT_IDS` - which providers a user may choose, and how they present

The backing data (`AGENT_DISPLAY_NAMES` record, `BETA_AGENTS` set) is exported but marked `@internal`. Use the functions above to access it.

### Provider Pickers: One Registry, Three Surfaces

Maestro asks the user to choose a provider in three places, and all three read
`AGENT_PICKER_META` in `src/shared/agentMetadata.ts`:

| Surface                       | Reads                                                     |
| ----------------------------- | --------------------------------------------------------- |
| New Agent modal               | `SUPPORTED_AGENTS` (re-exports `PICKABLE_AGENT_IDS`)      |
| New Agent Wizard tile strip   | `AGENT_TILES` (derived from `AGENT_PICKER_META`)          |
| Group Chat moderator dropdown | `AGENT_TILES`, filtered by what detection found installed |

The record is keyed by `AgentId`, so a new id does not compile until it is either
given picker metadata or explicitly set to `null`. Before that was true, the
three lists were hand-written and drifted: Grok and Qwen3 Coder were selectable
in the New Agent modal for months while being absent from the wizard and
un-pickable as a group chat moderator.

**Order and default are two different things.** `PICKABLE_AGENT_IDS` sorts the
record by display name, so all three surfaces render one alphabetical list and a
provider sits where the user expects no matter which one they open. The record's
key order is therefore irrelevant - put a new entry anywhere. What a picker
auto-selects comes from `AGENT_AUTOSELECT_ORDER` instead: a preference list whose
first installed entry wins. Defaulting to the head of the alphabetical list would
hand a fresh Group Chat to Antigravity CLI.

The moderator dropdown also reads `supportsGroupChatModeration`: a provider that
declares `false` is listed as "cannot moderate" and cannot be selected, and both
group chat storage and `maestro-cli group-chat` refuse it.

## Agent-Specific Details

### Claude Code

- **Binary:** `claude`
- **JSON Output:** `--output-format stream-json`
- **Resume:** `--resume <session-id>`
- **Read-only:** `--permission-mode plan`
- **Full access:** `--dangerously-skip-permissions`
- **Standard mode:** permission relay (`--permission-prompt-tool` + `--mcp-config`), also carries `AskUserQuestion` ask-backs; absent in full/read-only/interactive (TUI wrapper) paths. Over SSH, standard mode fails the spawn with an error rather than running without the relay (`handle-spawn.ts`)
- **Session Storage:** `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<encoded-path>/` (root follows the agent's resolved account dir)

### Codex

- **Binary:** `codex`
- **Transport:** `codex app-server` for interactive turns by default (steering, approvals, streamed reasoning); `codex exec --json` for turns with images, turns no user is watching, and agents set to `codexTransport: exec`
- **JSON Output:** `--json` (exec)
- **Batch Mode:** `exec` subcommand
- **Resume:** `resume <thread_id>` (v0.30.0+)
- **Read-only:** `--sandbox read-only`
- **YOLO Mode:** `--dangerously-bypass-approvals-and-sandbox` (enabled by default)
- **Session Storage:** `<CODEX_HOME or ~/.codex>/sessions/YYYY/MM/DD/*.jsonl` (root follows the agent's account dir)
- **Tool Display:** `exec --json` items `command_execution` (the `/bin/zsh -lc '...'` wrapper is unwrapped to the real command; a non-zero exit or `status: failed` is a failed badge), `file_change` (`apply_patch`, one line per file), `mcp_tool_call` (`mcp__server__tool`), `web_search`, and `todo_list` (`update_plan` checklist)

### OpenCode

- **Binary:** `opencode`
- **JSON Output:** `--format json --thinking` (`--thinking` is what makes `run` emit `reasoning` events; it rides `jsonOutputArgs` so read-only runs keep it)
- **Batch Mode:** `run` subcommand
- **Resume:** `--session <session-id>`
- **Read-only:** `--agent plan` (CLI-enforced), plus deny rules for that agent's shell, edits and subagents in `OPENCODE_CONFIG_CONTENT`
- **YOLO Mode:** No flag; `OPENCODE_CONFIG_CONTENT` env var (`"permission":{"*":"allow",...}`, question tool disabled) is set on every spawn, read-only included, so batch mode never blocks on a stdin prompt
- **Session Storage:** SQLite `opencode.db` (v1.2+) with a fallback to the older `storage/` JSON folder, under `$XDG_DATA_HOME/opencode`, `~/.local/share/opencode`, or `%APPDATA%\opencode`
- **Server transport:** opt-in `opencode serve` SDK path (`OpencodeServerSpawner`) behind the `encoreFeatures.opencodeServer` Encore gate, off by default, local + interactive + text prompts only; everything else stays on the CLI path
- **Multi-Provider:** Supports 75+ LLMs including Ollama, LM Studio, llama.cpp

### Copilot-CLI

- **Agent ID:** `copilot-cli`
- **Binary:** `copilot`
- **JSON Output:** `--output-format json`
- **Batch Mode:** `-p, --prompt <text>` with `--allow-all` (unattended full permissions)
- **Resume:** `--resume=<session-id>` (the only form Maestro emits; `--continue` is never used)
- **Read-only:** CLI-enforced via `--allow-tool=read,url`, `--deny-tool=write,shell,memory,github`, `--no-ask-user`
- **YOLO Mode:** `--allow-all` (same as batch mode; Copilot treats `--yolo` as an alias)
- **Thinking Display:** Streams `assistant.reasoning_delta` / `assistant.reasoning` into Maestro's thinking panel
- **Images:** Prompt-embedded `@/tmp/...` mentions (maps Maestro uploads to Copilot file/image mentions)
- **Session Storage:** `~/.copilot/session-state/<session-id>/` (local and SSH-remote)
- **Model Discovery:** Fetches available models from [models.dev](https://models.dev) (github-copilot provider) with a 3s timeout, falling back to the user's configured model in `~/.copilot/config.json`. See `readCopilotConfiguredModel` / `fetchCopilotModelsFromApi` in `src/main/agents/detector.ts`.
- **Known Limitations:**
  - **SSH interactive mode:** PTY-based interactive Copilot sessions do not go through `wrapSpawnWithSsh()`, so interactive Copilot over SSH remote is not supported. Batch mode (`-p`) over SSH works correctly via the standard child-process spawner.

### Grok CLI

Beta, tier-1 qualification pending: no Grok binary is qualified (`GROK_CAPABILITY_EVIDENCE.qualifiedVersions` is empty) and every live case is `not-run`. Full detail, refusals and evidence: the Grok CLI section of [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md).

- **Package / binary:** official `@xai-official/grok`, executable `grok` (candidate 1.0.70, unqualified). Not a community `grok-cli` package
- **Code:** definition and capabilities in `src/shared/maestro-lib/providers/`; parser `src/shared/maestro-lib/parsers/grok-output-parser.ts`; route selector and ACP driver `src/shared/maestro-lib/grok/`; desktop ACP spawner `src/main/process-manager/spawners/GrokAcpSpawner.ts`; history `src/main/storage/grok-session-storage.ts`
- **Routes:** `selectGrokRoute` picks one route per turn with no fallback. Full-access and read-only turns run headless (`--output-format streaming-json --prompt-file <owned .json>`); standard-permission turns and native commands need ACP (`grok agent stdio`), local only; ask-back questions are not answerable on either route yet and surface as an unavailable notice (P34). A gap is a structured refusal (`GrokRouteGap`)
- **Permissions:** desktop ACP requests go to the permission relay prompt (only an explicit Allow approves); a headless runtime turn has no consent port and is refused (`consent-port`). Read-only is `--permission-mode plan --deny Bash(*)` (containment unqualified, A11-F05); full access is `--always-approve`
- **Resume:** `--resume <session-id>` headless; ACP needs an advertised `loadSession`. The session ID (UUIDv7) arrives on the final `end` event headless
- **Accounts:** `GROK_HOME` (default `~/.grok`) is the state root and profile key, not a billing identity; `GROK_AUTH_PATH` / `GROK_AUTH` select credentials independently, so such profiles are withheld rather than merged
- **Session Storage:** `$GROK_HOME/sessions/<percent-encoded-cwd>/<session-uuid>/` (`summary.json`, `chat_history.jsonl`, `usage.json`), local and SSH-remote
- **Models / effort:** `-m` and `--reasoning-effort`, both empty by default (inherit). Options come from an owned local ACP observation (`AgentDetector.discoverGrokOptions`); an SSH remote keeps the configured value only. Context window defaults to 0 (unknown)
- **Tool Display / usage:** `tool_call` / `tool_call_update` become badges (readable output from ACP `content` blocks; non-zero `exit_code` marks failure). Usage per model call is summed and reported on `end` with `total_cost_usd` (observed on 1.0.41); unknown cost stays unknown
- **Withheld:** image input (the prompt-file plan refuses image turns; no tool-read fallback), context merge, slash commands, group chat moderation, append system prompt, project memory, additional directories, stdin prompts, steering, interactive PTY mode

### Factory Droid

- **Binary:** `droid`
- **JSON Output:** `-o stream-json`
- **Batch Mode:** `exec` subcommand with `--skip-permissions-unsafe`
- **Resume:** `-s <session-id>` (requires a prompt)
- **Read-only:** `--disabled-tools=Execute` on top of the `exec` default (CLI-enforced)
- **YOLO Mode:** `--skip-permissions-unsafe` (same as batch mode)
- **Session Storage:** `~/.factory/sessions/<encoded-project-path>/<uuid>.jsonl` (plus `<uuid>.settings.json` metadata)

### Antigravity CLI

- **Binary:** `agy`
- **JSON Output:** `--output-format stream-json`
- **Batch Mode:** `-p` (headless only; `requiresPromptToStart`)
- **Resume:** `--conversation <id>` (emitted as `conversation_id` on every event)
- **Read-only:** CLI-enforced through a session-only `--settings` permission deny list (`ANTIGRAVITY_READ_ONLY_SETTINGS`): shell, file writes and MCP are refused in every permission mode, reads still answer. `noToolsArgs` adds `read_file`/`read_url` for tab naming. `--sandbox` restricts terminal commands only and is not a write fence (verified agy 1.5.16)
- **Stdin prompt:** `--input-format stream-json` with one `{"event":"user",...}` line (`stdinPromptEncoder`); there is no raw-stdin form
- **Slash commands:** skills only, discovered by `agy -p /skills --output-format json` (`antigravity-skills.ts`, local or SSH) and expanded to `/<skill> $ARGUMENTS` plus the SKILL.md path (verified agy 1.5.24)
- **Extra directories:** `--add-dir <path>`, repeatable
- **YOLO Mode:** `--dangerously-skip-permissions`
- **History:** `AntigravitySessionStorage` reads `~/.gemini/antigravity-cli/conversation_summaries.db` and `conversations/<id>.db` (SQLite, protobuf steps; local only). The same stores feed lifetime stats (`getGlobalStats`) and Pianola memory history (`historical-inventory.ts`)
- **Thinking:** the stream reports only `thinking_tokens`; the summary text is read from the conversation store by `antigravity-step-store.ts`
- **Accounts:** one per machine. State lives in a fixed `~/.gemini/antigravity-cli` and credentials in the OS keyring, so there is no `PROVIDER_PROFILE_CONFIGS` entry
- **Usage:** `result.usage` is the conversation's running total on a resumed turn, so the parser sums the turn's step usage instead
- **Known Limitations:** no MCP overlay file, so MCP injection stays unverified; `agy acp` steering is not wired; Auto Run tier models are checked against the account's `agy models` list (an account without Neon or Carbon refuses them)

### Qwen3 Coder

- **Binary:** `qwen` (Gemini CLI fork)
- **JSON Output:** `--output-format stream-json`
- **Batch Mode:** `-y` (no subcommand)
- **Resume:** `--resume <session-id>`
- **Read-only:** `--approval-mode plan` plus `--exclude-tools=` for the file-writing tools (`readOnlyCliEnforced: true` in definitions)
- **YOLO Mode:** `-y`
- **Working Directory:** `--include-directories <dir>`
- **Login:** bare `qwen`, then `/auth` (the binary in `AGENT_LOGIN_COMMANDS` must equal the definition's `binaryName`; `definitions.test.ts` enforces that and the read-only parity for every agent)

### Hermes

- **Binary:** `hermes`
- **Batch Mode:** `chat -Q --yolo`
- **Prompt:** `-q <prompt>`, or `--query-file -` to read it from stdin
- **Model:** `-m <model>`
- **YOLO Mode:** `--yolo`
- **Known Limitations:** plain-text output only (`supportsJsonOutput: false`, no parser), no resume, no read-only mode, no session storage, no thinking display

### Pi

- **Binary:** `pi`
- **JSON Output:** `--mode json`
- **Batch Mode:** `-p` (no `--` prompt separator; `noPromptSeparator: true`)
- **Resume:** `--session <session-id>`
- **Read-only:** `--tools read,grep,find,ls` (CLI-enforced)
- **Known Limitations:** no session storage

### Oh My Pi

- **Binary:** `omp`
- **JSON Output:** `--mode json`
- **Batch Mode:** `-p`, prompt as a positional arg after `--` (never stdin)
- **Resume:** `--resume <session-id>`
- **Read-only:** `--tools read,grep,glob` (CLI-enforced)
- **Session Storage:** `~/.omp/agent/sessions/<cwd-slug>/<ISO-timestamp>_<sessionId>.jsonl`, local only (SSH returns no sessions)
- **Model Discovery:** `omp models --json` across every configured provider

## Adding New Agents

First decide whether the agent needs its own provider: see [Protocol Providers](PROVIDER-SUPPORT.md#protocol-providers). To add support for a new agent:

1. Add agent ID to `src/shared/agentIds.ts` → `AGENT_IDS` tuple
2. Add agent definition to `src/shared/maestro-lib/providers/definitions.ts` → `AGENT_DEFINITIONS`
3. Define capabilities in `src/shared/maestro-lib/providers/capabilities.ts` → `AGENT_CAPABILITIES`, one decision per row of the [Capability Reference](PROVIDER-SUPPORT.md#capability-reference)
4. Add display name and beta status to `src/shared/agentMetadata.ts` (internal maps, accessed via `getAgentDisplayName()` / `isBetaAgent()`)
5. Add context window default to `src/shared/agentConstants.ts` → `DEFAULT_CONTEXT_WINDOWS`
6. **Register it in the pickers**: add an entry to `AGENT_PICKER_META` in `src/shared/agentMetadata.ts`, or `null` to withhold it. This is what makes the provider appear in the New Agent modal, the wizard tile strip, and the Group Chat moderator dropdown
7. Add a re-auth command to `AGENT_LOGIN_COMMANDS` in `src/shared/agentMetadata.ts`
8. Draw the tile logo: a `case` in `AgentSelectionScreen/components/AgentLogo.tsx`, plus a glyph in `src/renderer/constants/agentIcons.ts`
9. Add install locations to `src/shared/maestro-lib/launch/path-prober.ts` if the binary does not always land on `$PATH`
10. New capability flags go in `AgentCapabilities` and `DEFAULT_CAPABILITIES` in `src/shared/types.ts`; the renderer imports that shared type, so there is nothing to sync by hand. Add a row to the [Capability Reference](PROVIDER-SUPPORT.md#capability-reference)
11. (If `supportsJsonOutput`) Create output parser in `src/shared/maestro-lib/parsers/{agent}-output-parser.ts`, register it in both `src/shared/maestro-lib/parsers/index.ts` and `src/shared/maestro-lib/parsers/parser-factory.ts` (CI checks only the first; turns run on the second)
12. (If `supportsSessionStorage`) Create session storage extending `BaseSessionStorage` in `src/main/storage/`
13. (If the agent has an output parser) Add error patterns to `src/shared/agentErrorPatterns.ts` - required, not optional: `agent-completeness.test.ts` fails CI when a registered parser has no patterns. The bank is shared so the renderer wizard classifies through the same patterns; `src/main/parsers/error-patterns.ts` is the main-process face of it
14. **Declare provider translation support or its explicit limits**: follow [Provider Translation Contract](PROVIDER-SUPPORT.md#provider-translation-contract) for native session import/export, memory discovery, skill/subagent projection, incremental sync, and directional/versioned validation. A History reader or resume flag alone does not qualify a provider for warning-free switching.

Translation registration lives in `src/shared/maestro-lib/translation/adapters.ts` (`createTranslationRegistry`). Implement `TranslationAdapter.extract`/`stage`, declare each direction's source/destination minimum and tested versions, and use `planTranslation`/`applyTranslation`/`recoverTranslation` through the shared host service. Every direction remains unverified. Project knowledge and explicitly selected user resources are the scope; account-global imports and file-write-only certification are excluded. See the [implemented contract](PROVIDER-SUPPORT.md#implemented-entry-points-and-registration).

Reuse `translationVersionLimitation()` from `translation/support.ts`: invalid semver or a version below `minVersion` blocks with `unknown-version`; a version at or above the minimum but absent from `testedVersions` warns with `untested-version`, naming the installed and tested versions. A certified direction remains unverified for untested versions. Tested versions describe schema coverage, not native certification; per-record schema blocks still apply.

Keep picker hints and native registration on the renderer-safe declarations in `src/shared/maestro-lib/translation/support.ts`. Edit Agent marks declared destinations with a memory/history preview indicator, reads preflight on selection, and applies migration on Save Changes with activity status. The indicator does not bypass version checks or certify native resume.

Reuse native extraction's tool-link validation: duplicate calls/results, results preceding their calls, missing linkage and invalid message roles block staging. Preserve original evidence and parallel-call ordering instead of repairing history by replay or reordering.

Reuse selected-root validation for native targets and resource links. Persist the staged destination checkpoint before mapping commit; recovery must preserve later native work and settle the previous operation before another migration. Reuse `commitTranslationSession` to reject changed native source IDs across open/closed tabs and the saved inventory while permitting already applied destination mappings.

Apply `assertTranslationTarget` to native transcript reads and rechecks, not only writes. Confine return-trip managed knowledge and owned projections to their project roots, retain link evidence without importing unselected account bodies, and include managed collection limitations in preflight.

Recovery/rollback may mutate only the current operation; historical status is read only. Committed journals cannot be rolled back after another switch. Build import-channel environments with the destination's shared launch resolver and pin the selected account root. Start the channel only for ready plans with no limitations or accepted warnings; certified complete plans need no acceptance flag.

Direct `applyTranslation` retries return the saved committed result or refuse existing staging evidence without writes. Use recovery/rollback for non-planned operations or journals with native mappings/writes; never replay an uncertain import.

The host retains the reviewed `planId` on apply after a fresh fingerprint check. It returns a saved committed result only for the current, settled operation; historical retries and unfinished staging require status or recovery rather than a new import.

Journal creation intent separately from confirmed exclusive ownership; rollback must retain unowned collisions and dangling links. Archive and validate all projection/write/mapping backups on write and reload; direct library rollback validates every backup hash before any target mutation. Validate absent rollback targets against the selected root before restoring backups, and restore missing files only for journaled deletions. Keep migration replies open through the CLI/web bridge, and treat a reply timeout as uncertain completion requiring status inspection.

Resume saved turn deferrals through the shared renderer client, preserving their warning acceptance. Match complete canonical limitations, including tab, artifact, severity and message; changed evidence or legacy code/artifact-only acceptance requires renewed review. Clean deferrals need no acceptance flag; limitations discovered after the source finishes require a new review.

The `agent-completeness.test.ts` CI test will fail if required steps are missed. See [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md) for comprehensive integration documentation.
