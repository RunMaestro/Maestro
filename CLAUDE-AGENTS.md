# CLAUDE-AGENTS.md

Agent support documentation for the Maestro codebase. For the main guide, see [[CLAUDE.md]]. For detailed integration instructions, see [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md).

## Supported Agents

| ID              | Name            | Status     | Notes                                                                                                                                                             |
| --------------- | --------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-code`   | Claude Code     | **Active** | Primary agent, `--print --verbose --output-format stream-json`                                                                                                    |
| `codex`         | Codex           | **Active** | Full support, `--json`, YOLO mode default                                                                                                                         |
| `opencode`      | OpenCode        | **Beta**   | Multi-provider support (75+ LLMs), SQLite `opencode.db` session storage with JSON fallback                                                                        |
| `factory-droid` | Factory Droid   | **Beta**   | Factory's AI coding assistant, `-o stream-json`                                                                                                                   |
| `copilot-cli`   | Copilot-CLI     | **Beta**   | `-p/--prompt`, `--output-format json`, `--resume`, `@image` mentions, permission filters, reasoning stream, models.dev model picker                               |
| `grok`          | Grok CLI        | **Beta**   | `-p` headless, `--output-format streaming-json` (JSONL), `--resume`, `--permission-mode plan --deny Bash(*)`, thought/text deltas, models_cache.json model picker |
| `antigravity`   | Antigravity CLI | **Beta**   | `agy -p`, `--output-format stream-json`, `--conversation <id>`, `--model` / `--effort`, 30m `--print-timeout`                                                     |
| `qwen3-coder`   | Qwen3 Coder     | **Beta**   | Gemini CLI fork, stream-json headless interface, `--resume`                                                                                                       |
| `hermes`        | Hermes          | **Beta**   | Nous Research's coding agent                                                                                                                                      |
| `pi`            | Pi              | **Beta**   | Bring-your-own agent harness                                                                                                                                      |
| `omp`           | Oh My Pi        | **Beta**   | Multi-model coding agent; prompt must be a positional arg, never stdin                                                                                            |
| `terminal`      | Terminal        | Internal   | Hidden from UI, used for shell sessions                                                                                                                           |
| `gemini-cli`    | Gemini CLI      | Hidden     | Back-compat only: `hidden: true` in definitions, picker entry `null`, placeholder capabilities. Superseded by `antigravity`; not pickable                         |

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

- **Binary:** `grok`
- **JSON Output:** `--output-format streaming-json` (JSONL: `thought`, `text`, `end`, `error` events)
- **Batch Mode:** `-p/--single <prompt>` (headless, no subcommand)
- **Resume:** `--resume <session-id>` (session ID is a UUIDv7, emitted only on the final `end` event)
- **Read-only:** `--permission-mode plan --deny Bash(*)` (CLI-enforced; plan mode alone lets a cancelled headless permission prompt kill the whole turn, the deny rule resolves by policy so the turn survives)
- **YOLO Mode:** `--always-approve` (also used for batch mode)
- **Thinking Display:** Streams `thought` deltas into Maestro's thinking panel
- **Tool Events:** grok 1.x emits `tool_call` / `tool_call_update` and the parser reads them (0.2.93 emitted none)
- **Session Storage:** `~/.grok/sessions/<percent-encoded-cwd>/<session-uuid>/` (local and SSH-remote)
- **Model Discovery:** Reads `<GROK_HOME or ~/.grok>/models_cache.json` (grok-4.5 at 500K context, grok-composer-2.5-fast at 200K), then parses `grok models` output, then a static fallback list
- **Reasoning Effort:** `--reasoning-effort` with none, minimal, low, medium, high, xhigh, max (grok-4.5 rejects `none`)
- **Known Limitations:**
  - **No usage or cost in the stream:** context usage and cost widgets stay empty
  - **Batch-only:** interactive PTY mode is not wired (same posture as Codex)
  - **No image input**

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
- **Read-only:** Not supported (`supportsReadOnlyMode: false`). `--sandbox` is best-effort: it restricts terminal commands, but workspace reads and writes stay auto-allowed
- **YOLO Mode:** `--dangerously-skip-permissions`
- **Known Limitations:** no session storage (on-disk format undocumented), no thinking display (only `thinking_tokens` counts), and no tool-disabling flag, so a tab-naming run (`readOnlyMode: true`, empty `noToolsArgs`) can still touch workspace files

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

The `agent-completeness.test.ts` CI test will fail if required steps are missed. See [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md) for comprehensive integration documentation.
