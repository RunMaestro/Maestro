# CLAUDE-AGENTS.md

Agent support documentation for the Maestro codebase. For the main guide, see [[CLAUDE.md]]. For detailed integration instructions, see [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md).

## Provider switching and translation

The Ensemble plugin and composer provider selector have been removed. Change the agent default in Edit Agent. Preserve existing tab provider pins, captured turn ownership and parked native sessions for compatibility; native translation before sending and its warning review remain intact.

A committed native translation adds a **Context translated from ...** marker to the transcript. `ContextTranslationCard` discloses the source and destination versions, verification status, record/resource counts, and accepted limitations. The marker stays separate from subsequent replies and survives transcript persistence.

Changing the agent's default provider in Edit Agent is a plain switch unless **Convert memory and session history** is checked. Plain switching parks native sessions across open and retained tabs through `switchAgentProvider()` and `mapAgentAiTabs()`; explicitly pinned tabs keep their provider. Conversions retain the reviewed-plan and limitation-acceptance controls. Keep `projectResourcesIntoRepo` and `convertProviderHistory` as separate save arguments so opting into conversion does not install resources into the project.

## Supported Agents

| ID              | Name            | Status     | Notes                                                                                                                                                                                                                                     |
| --------------- | --------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-code`   | Claude Code     | **Active** | Primary agent, `--print --verbose --output-format stream-json`                                                                                                                                                                            |
| `codex`         | Codex           | **Active** | Full support, `--json`, YOLO mode default                                                                                                                                                                                                 |
| `opencode`      | OpenCode        | **Beta**   | Multi-provider support (75+ LLMs), SQLite `opencode.db` session storage with JSON fallback                                                                                                                                                |
| `kilo`          | Kilo            | **Beta**   | Fork of OpenCode: same `run --format json` CLI, JSONL events, and storage layout under `~/.local/share/kilo` / `kilo.db`                                                                                                                  |
| `factory-droid` | Factory Droid   | **Beta**   | Factory's AI coding assistant, `-o stream-json`                                                                                                                                                                                           |
| `copilot-cli`   | Copilot-CLI     | **Beta**   | `-p/--prompt`, `--output-format json`, `--resume`, `@image` mentions, permission filters, reasoning stream, models.dev model picker                                                                                                       |
| `grok`          | Grok CLI        | **Beta**   | Official `@xai-official/grok`; headless `--prompt-file` + `streaming-json` for full-access/read-only, `grok agent stdio` (ACP) for standard permission; no version qualified yet                                                          |
| `antigravity`   | Antigravity CLI | **Beta**   | `agy -p`, `--output-format stream-json`, `--conversation <id>`, `--model` / `--effort`, 30m `--print-timeout`, `--settings` read-only, `--add-dir`, stdin input, thinking, exit codes, and History from its SQLite stores, images by path |
| `qwen3-coder`   | Qwen3 Coder     | **Beta**   | Gemini CLI fork, stream-json headless interface, `--resume`                                                                                                                                                                               |
| `hermes`        | Hermes          | **Beta**   | Nous Research's coding agent                                                                                                                                                                                                              |
| `pi`            | Pi              | **Beta**   | Bring-your-own agent harness                                                                                                                                                                                                              |
| `omp`           | Oh My Pi        | **Beta**   | Multi-model coding agent; prompt must be a positional arg, never stdin                                                                                                                                                                    |
| `terminal`      | Terminal        | Internal   | Hidden from UI, used for shell sessions                                                                                                                                                                                                   |
| `gemini-cli`    | Gemini CLI      | Hidden     | Back-compat only: `hidden: true` in definitions, picker entry `null`, placeholder capabilities. Superseded by `antigravity`; not pickable                                                                                                 |

## Native control transports

The current CLI/PTY transport remains the default. Qualified providers can opt into native ACP, SDK, HTTP/SSE, or JSON-RPC control per agent; capabilities and steering semantics differ by transport. See [Native Harness Control](docs/agent-guides/NATIVE-HARNESS-CONTROL.md) for the support matrix, ownership rules, runtime requirements, and live-verification status.

## Agent Capabilities

Each agent declares capabilities that control UI feature availability. The `AgentCapabilities` interface lives in `src/shared/types.ts` (27 required booleans, the required `tokenSpeedMeasurement`, and 2 optional: `supportsStandardPermissionMode?`, `imageResumeMode?`); `src/main/agents/capabilities.ts` re-exports it alongside the per-agent `AGENT_CAPABILITIES` record. The table below shows key capabilities; see [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md) for the complete list.

| Capability                        | Description                                          | UI Feature Controlled                                |
| --------------------------------- | ---------------------------------------------------- | ---------------------------------------------------- |
| `supportsResume`                  | Can resume previous conversations                    | Resume button                                        |
| `supportsReadOnlyMode`            | Has plan/read-only mode                              | Read-only toggle                                     |
| `supportsStandardPermissionMode?` | Live permission relay works (Claude only)            | `standard` in permission toggle                      |
| `supportsJsonOutput`              | Emits structured JSON                                | Output parsing                                       |
| `supportsSessionId`               | Emits provider session ID                            | Session ID pill                                      |
| `supportsImageInput`              | Accepts image attachments                            | Attach image button                                  |
| `supportsImageInputOnResume`      | Accepts images when resuming                         | Attach button on resume                              |
| `supportsSlashCommands`           | Has discoverable commands                            | Slash autocomplete                                   |
| `supportsSessionStorage`          | Persists browsable provider sessions                 | Sessions browser                                     |
| `supportsCostTracking`            | Reports token costs                                  | Cost widget                                          |
| `supportsUsageStats`              | Reports token counts                                 | Context window widget                                |
| `supportsBatchMode`               | Runs per-message                                     | Batch processing                                     |
| `requiresPromptToStart`           | No eager spawn - needs prompt                        | Deferred spawn                                       |
| `supportsStreaming`               | Streams output                                       | Real-time display                                    |
| `supportsModelSelection`          | Supports --model flag                                | Model dropdown                                       |
| `supportsResultMessages`          | Distinguishes final result                           | Message classification                               |
| `supportsThinkingDisplay`         | Emits thinking/reasoning content                     | Thinking panel                                       |
| `supportsContextMerge`            | Can receive merged context                           | Merge option                                         |
| `supportsContextExport`           | Can export context                                   | Export option                                        |
| `supportsWizard`                  | Supports inline wizard structured output             | Wizard agent selection                               |
| `supportsGroupChatModeration`     | Can serve as group chat moderator                    | Moderator dropdown                                   |
| `usesJsonLineOutput`              | Uses JSONL output in batch mode                      | CLI batch parsing strategy                           |
| `usesCombinedContextWindow`       | Uses combined input+output context                   | Context bar display mode                             |
| `supportsStreamJsonInput`         | Accepts stream-json input via stdin                  | Image input method                                   |
| `supportsPromptViaStdin`          | CLI reads the prompt from stdin                      | Windows prompt delivery                              |
| `supportsAppendSystemPrompt`      | Has `--append-system-prompt`                         | System prompt delivery (else embedded in first turn) |
| `supportsProjectMemory`           | Keeps a browsable memory store on disk               | Memory Viewer                                        |
| `supportsAdditionalDirectories`   | CLI can grant extra dirs (needs `additionalDirArgs`) | Enforced vs advisory Additional Directories          |
| `tokenSpeedMeasurement`           | `'transcript'`, `'stream'` or `'none'` (required)    | Token Speed on the Usage Dashboard                   |
| `imageResumeMode?`                | Image handling on resume (optional)                  | Resume image strategy                                |

### Accessing Capabilities

| Context             | Function                                   | Import                                             |
| ------------------- | ------------------------------------------ | -------------------------------------------------- |
| Main process        | `hasCapability(agentId, 'flagName')`       | `src/main/agents/capabilities.ts`                  |
| Renderer callbacks  | `hasCapabilityCached(agentId, 'flagName')` | `src/renderer/hooks/agent/useAgentCapabilities.ts` |
| Renderer components | `useAgentCapabilities(toolType)` hook      | Same file                                          |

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

Note that the `supportsGroupChatModeration` capability flag is advisory - the
moderator dropdown does not filter on it, and offers any installed provider.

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
- **JSON Output:** `--json`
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
- **Model Discovery:** Fetches available models from [models.dev](https://models.dev) (github-copilot provider) with a 3s timeout, falling back to the user's configured model in `~/.copilot/config.json` (over SSH, the remote's `$COPILOT_CONFIG_DIR/config.json`). See `src/main/agents/copilot-model-catalog.ts`.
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
- **Models / effort:** `-m` and `--reasoning-effort`, both empty by default (inherit). Options come from an owned local ACP observation (`AgentDetector.discoverGrokOptions`), else the account's `models_cache.json`; an SSH remote reads its own `models_cache.json` (the agent's `GROK_HOME`, else the remote's) through `readRemoteGrokModelsCache()`. Context window defaults to 0 (unknown)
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
- **Model Discovery:** the `Available Models:` and `Custom Models:` sections of `droid exec --help`, minus `[Deprecated]` rows and Droid's `auto` (Maestro's word). Local and SSH (`src/main/agents/cli-model-catalogs.ts`)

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
- **Model Discovery:** no listing command (`qwen models` would run as a prompt). Reads `$QWEN_HOME/settings.json` (default `~/.qwen`): `model.name`, the main-picker `modelProviders` entries, and `coder-model` under Qwen OAuth. Local and SSH (`src/main/agents/cli-model-catalogs.ts`)
- **Login:** bare `qwen`, then `/auth` (the binary in `AGENT_LOGIN_COMMANDS` must equal the definition's `binaryName`; `definitions.test.ts` enforces that and the read-only parity for every agent)

### Hermes

- **Binary:** `hermes`
- **Batch Mode:** `chat -Q --yolo`
- **Prompt:** `-q <prompt>`, or `--query-file -` to read it from stdin
- **Model:** `-m <model>`
- **YOLO Mode:** `--yolo`
- **Model Discovery:** no listing command (`hermes model` is an interactive wizard). Reads `$HERMES_HOME/config.yaml` (the default model and provider) and `provider_models_cache.json` (the models its picker cached for that provider). Local and SSH (`src/main/agents/cli-model-catalogs.ts`)
- **Known Limitations:** plain-text output only (`supportsJsonOutput: false`, no parser), no resume, no read-only mode, no session storage, no thinking display

### Pi

- **Binary:** `pi`
- **JSON Output:** `--mode json`
- **Batch Mode:** `-p` (no `--` prompt separator; `noPromptSeparator: true`)
- **Resume:** `--session <session-id>`
- **Read-only:** `--tools read,grep,find,ls` (CLI-enforced)
- **Model Discovery:** `pi --list-models` (prints its table to stderr), as `provider/model`. Local and SSH (`src/main/agents/cli-model-catalogs.ts`)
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

To add support for a new agent:

1. Add agent ID to `src/shared/agentIds.ts` → `AGENT_IDS` tuple
2. Add agent definition to `src/main/agents/definitions.ts` → `AGENT_DEFINITIONS`
3. Define capabilities in `src/main/agents/capabilities.ts` → `AGENT_CAPABILITIES` (27 required booleans + 2 optional)
4. Add display name and beta status to `src/shared/agentMetadata.ts` (internal maps, accessed via `getAgentDisplayName()` / `isBetaAgent()`)
5. Add context window default to `src/shared/agentConstants.ts` → `DEFAULT_CONTEXT_WINDOWS`
6. **Register it in the pickers**: add an entry to `AGENT_PICKER_META` in `src/shared/agentMetadata.ts`, or `null` to withhold it. This is what makes the provider appear in the New Agent modal, the wizard tile strip, and the Group Chat moderator dropdown
7. Add a re-auth command to `AGENT_LOGIN_COMMANDS` in `src/shared/agentMetadata.ts`
8. Draw the tile logo: a `case` in `AgentSelectionScreen/components/AgentLogo.tsx`, plus a glyph in `src/renderer/constants/agentIcons.ts`
9. Add install locations to `src/main/agents/path-prober.ts` if the binary does not always land on `$PATH`
10. New capability flags go in `AgentCapabilities` and `DEFAULT_CAPABILITIES` in `src/shared/types.ts`; the renderer (`useAgentCapabilities.ts`, `types/index.ts`, `global.d.ts`) imports that shared type, so there is nothing to sync by hand
11. (If `supportsJsonOutput`) Create output parser in `src/main/parsers/{agent}-output-parser.ts`, register in `src/main/parsers/index.ts`
12. (If `supportsSessionStorage`) Create session storage extending `BaseSessionStorage` in `src/main/storage/`
13. (If the agent has an output parser) Add error patterns to `src/shared/agentErrorPatterns.ts` - required, not optional: `agent-completeness.test.ts` fails CI when a registered parser has no patterns. The bank is shared so the renderer wizard classifies through the same patterns; `src/main/parsers/error-patterns.ts` is the main-process face of it
14. **Declare provider translation support or its explicit limits**: follow [Provider Translation Contract](PROVIDER-SUPPORT.md#provider-translation-contract) for native session import/export, memory discovery, skill/subagent projection, incremental sync, and directional/versioned validation. A History reader or resume flag alone does not qualify a provider for warning-free switching.

Translation registration lives in `src/shared/maestro-lib/translation/adapters.ts` (`createTranslationRegistry`). Implement `TranslationAdapter.extract`/`stage`, declare each direction's source/destination minimum and tested versions, and use `planTranslation`/`applyTranslation`/`recoverTranslation` through the shared host service. Status (2026-10-17): Claude Code `2.1.296` -> Codex `0.162.1` and Codex `0.162.1` -> Claude Code `2.1.296` remain unverified. These are the minimum versions and initial declared synthetic schema-coverage versions. Isolated live QA on Claude Code 2.1.302 and Codex 0.163.0 verified conversation recall in both directions and access to carried project resource definitions. Execution continuity and repeated incremental synchronization remain uncertified; both directions remain unverified. Project knowledge and explicitly selected user resources are the scope; account-global imports and file-write-only certification are excluded. See the [implemented contract](PROVIDER-SUPPORT.md#implemented-entry-points-and-registration).

Use `planTabTranslation()` / `applyTabTranslation()` for exactly one tab, with `TranslationRequest.tabId` on the existing migration channel. They share the agent-wide archive, checkpoint, resource reconciliation, journal and recovery; other tabs, defaults and queued snapshots stay intact. Agent-wide switches translate open `aiTabs` only and park the remaining identities with `pendingTranslation`. Edit Agent and CLI dry-run show counts for "Translated now" and "Translated on next use". Reopening, waking and History resume do no native translation.

Desktop direct sends and queue processing call `prepareProviderTranslationForSend()`, which wraps the same `prepareTabForSend()` gate that headless `createRuntimeTurns()` uses. Native work lives in `NativeTranslationService`, with thin desktop/runtime hosts. A pending source is imported before resume, even if the destination already has an older native session. Preserve the provider/model/effort captured when sending or queuing. Live source turns defer; new warnings and blocks hold the message for review without losing it. Reuse `translationWarningsAccepted()` for direction/version-bound warning acceptance and the `review-translation` toast action for tab-specific review. See [tab scope and translate-at-send](PROVIDER-SUPPORT.md#tab-scope-and-translate-at-send).

Reuse `translationVersionLimitation()` from `translation/support.ts`: invalid semver or a version below `minVersion` blocks with `unknown-version`; a version at or above the minimum but absent from `testedVersions` warns with `untested-version`, naming the installed and tested versions. A certified direction remains unverified for untested versions. Tested versions describe schema coverage, not native certification; per-record schema blocks still apply.

Translation previews count user/assistant messages separately from native records. Context capacity uses the destination's saved context-window override, model limit, provider configuration, then provider fallback. A serialized-size estimate above that capacity adds a `context-capacity` warning for review; it does not block translation or truncate history.

Keep picker hints and native registration on the renderer-safe declarations in `src/shared/maestro-lib/translation/support.ts`. Edit Agent marks declared destinations with a memory/history preview indicator, reads preflight on selection, and applies migration on Save Changes with activity status. The indicator does not bypass version checks or certify native resume.

SSH translation selects `resolveSshTranslationHost()` and `createSshTranslationFs()` before native access. The native host resolves remote identity and discovery; its shared `TranslationFs` port handles native reads/writes, readback and rollback; archives, checkpoints, journals and process locks stay local. An unresolved remote fails without local fallback. Remote prerequisites include supported provider binaries, POSIX `sh`, `base64 -d`, `realpath` or working `readlink -f`, Git and GNU/BSD filesystem tools. Only the Codex import channel uses remote `codex app-server` with a pinned destination `CODEX_HOME`; ordinary SSH turns stay on `codex exec`. See [SSH boundaries and prerequisites](PROVIDER-SUPPORT.md#ssh-translation-boundaries-and-prerequisites).

An SSH agent's shared knowledge paths are the remote's. `projectKnowledge.remoteHost` ties them to the SSH config they were read through; `wrapSpawnWithSsh()` checks the host and the folder before it names them, and local or mismatched hosts ignore them. **2026-10-17: SSH live check skipped** under the explicit acceptance input. Both SSH directions remain unverified and native certification is deferred. Fake-remote regression cases were authored and statically checked, not executed; the evidence ledger is [[Plans/provider-translation-layer]].

Claude's project memory folder is the one store, and a switch never copies it. The agent record names it (`projectKnowledge`, one of the per-provider settings), and every launch tells the provider where the live files are. Pass `projectKnowledge` from any new launch surface. The Memory Viewer shows the shared folder. File access does not certify recall. Contract: [Memory and resource discovery](PROVIDER-SUPPORT.md#memory-and-resource-discovery).

`TranslationScope.projectResourcesIntoRepo` defaults to false for each switch. Without opt-in, `resource-not-projected` lists omitted instruction aliases, skills and subagents as info, and the launch still names their live paths. Edit Agent's unchecked "Also install skills and subagents into the project (git-excluded)" checkbox and CLI `update-agent <id> --provider <type> --project-resources` call the same migration service. Opt-in writes native resources and journals a Maestro-marked block of repository-relative paths in `<git common dir>/info/exclude`; rollback removes its own entries while preserving later user entries. This repository-local ignore file lives on the provider host and does not untrack existing files. Non-Git projects install with a `resource-git-exclude-unavailable` info note and no exclude edit.

Native extraction checks project ownership at the session origin: the first Claude row with `cwd` or Codex `session_meta.payload.cwd`. Reuse `isPathAtOrUnderRoot()` on paths resolved through the selected native filesystem; origins equal to or inside `identity.projectRoot` are allowed, and outside origins block with `native-project-root-mismatch`. Later cwd changes produce one `native-cwd-drift` info entry per conversation, including moves outside the project; original directories remain source evidence.

Compaction carries the source provider's own latest summary plus later records; Maestro never writes a summary itself. Claude starts at the first `isCompactSummary: true` user row after the last `compact_boundary`. Codex carries the last `compacted.payload.replacement_history` when non-empty, otherwise its legacy `message` summary, then later Responses items. Earlier records remain archive-only with original bytes and checkpoint identities intact. Reuse `activeContextRecords()` from `translation/context-window.ts` for projection, capacity and plan counts; unmarked legacy records remain active. `compaction-window` reports active/archive counts as info, while real branches and sidechains still warn with `native-boundary`. Missing latest summary/history blocks. See [[Plans/provider-translation-native-formats]] for mapping and return-hop behavior.

Reuse native extraction's tool-link validation within the active window: duplicate calls/results, results preceding their calls, missing linkage and invalid message roles block staging. An unanswered call before later user/assistant conversational content still blocks with `unfinished-tool-call`. Trailing unanswered calls retain their portable/native evidence with `interrupted: true`; `projectConversation` omits them from the destination and emits no fabricated result. Extraction adds `interrupted-tool-call-dropped` as a warning naming the call IDs. Tool-only rows and runtime metadata do not advance the conversation. Preserve completed parallel calls and surrounding text; busy source turns still defer before extraction.

Use `limitationsNeedingAcceptance()` from `translation/index.ts` for all acceptance gates. Severity `info` needs no acceptance, `warning` requires review and `block` prevents translation; only blocks drive blocked plan status. Recurring `opaque-runtime-state`, `native-attachment-state`, `historical-instructions` and `native-cwd-drift` entries are info. Possible data or behavior loss and unverified native resume remain warnings. Edit Agent puts info in collapsed Notes; CLI prints `Notes:` separately from warnings.

Reuse selected-root validation for native targets and resource links. Persist the staged destination checkpoint before mapping commit; recovery must preserve later native work and settle the previous operation before another migration. Reuse `commitTranslationSession` to reject changed native source IDs across open/closed tabs and the saved inventory while permitting already applied destination mappings.

Apply `assertTranslationTarget` to native transcript reads and rechecks, not only writes. Confine return-trip managed knowledge to the host's trusted knowledge root and owned native projections to the project. Old `.maestro/provider-knowledge/<agent-hash>/<operation-id>/` journals remain recoverable and reversible with project-root checks, but cannot authorize new writes or launch bindings. Retain link evidence without importing unselected account bodies, and include managed collection limitations in preflight.

Recovery/rollback may mutate only the current operation; historical status is read only. Committed journals cannot be rolled back after another switch. Build import-channel environments with the destination's shared launch resolver and pin the selected account root. Start the channel only for ready plans with no warnings or accepted warnings; info-only plans need no acceptance flag.

Direct `applyTranslation` retries return the saved committed result or refuse existing staging evidence without writes. Use recovery/rollback for non-planned operations or journals with native mappings/writes; never replay an uncertain import.

The host retains the reviewed `planId` on apply after a fresh fingerprint check. It returns a saved committed result only for the current, settled operation; historical retries and unfinished staging require status or recovery rather than a new import.

Journal creation intent separately from confirmed exclusive ownership; rollback must retain unowned collisions and dangling links. Archive and validate all projection/write/mapping backups on write and reload; direct library rollback validates every backup hash before any target mutation. Validate absent rollback targets against the selected root before restoring backups, and restore missing files only for journaled deletions. Keep migration replies open through the CLI/web bridge, and treat a reply timeout as uncertain completion requiring status inspection.

Resume saved turn deferrals through the shared renderer client, preserving their warning acceptance. Store and compare only complete warning entries with `canonicalJson`, including tab, artifact, severity and message. New or changed warnings and legacy code/artifact-only acceptance require renewed review when warnings remain. Info changes do not require review; deferrals without warnings need no acceptance flag.

The host emits one `provider-translation-plan` Sentry info event per built plan through the existing `captureMessage()` utility. Its extra fields are exactly `sourceProvider`, `destinationProvider`, `sourceVersion`, `destinationVersion`, `status`, `verification` and `limitationCounts` (code counts grouped by `info`/`warning`/`block`). Exclude messages, paths, tab/session/agent IDs and content. Plan telemetry does not certify a completed migration or native resume.

The `agent-completeness.test.ts` CI test will fail if required steps are missed. See [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md) for comprehensive integration documentation.
