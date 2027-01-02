<!-- Verified 2026-12-27 against rc (8dbda53399) -->

# Agent Infrastructure Reference

Complete reference for Maestro's agent registration system: agent IDs, definitions, capabilities, detection, output parsers, error patterns, session storage, and process management.

---

## Agent Registration Pipeline

```text
1. Agent IDs         src/shared/agentIds.ts                               Single source of truth for all agent IDs
2. Definitions       src/shared/maestro-lib/providers/definitions.ts      CLI args, config options, argument builders
3. Capabilities      src/shared/maestro-lib/providers/capabilities.ts     What each agent can do
4. Detection         src/main/agents/detector.ts                          Runtime binary detection + PATH resolution
5. Output Parsers    src/shared/maestro-lib/parsers/                      JSON output normalization per agent
6. Error Patterns    src/shared/agentErrorPatterns.ts                     Regex patterns for error detection
7. Session Storage   src/main/storage/                                    Per-agent session file reading
8. Picker Registry   src/shared/agentMetadata.ts                          Whether and how the user can choose it
```

`definitions.ts`, `capabilities.ts` and `path-prober.ts` in `src/main/agents/`, and `index.ts`, `agent-output-parser.ts`, `parser-factory.ts` and `error-patterns.ts` in `src/main/parsers/`, only re-export the shared module of the same name. Import from either; edit the shared one.

This pipeline is for a provider that Maestro runs through its own CLI. For an agent that is reached only through a protocol, read [Protocol Providers](../../PROVIDER-SUPPORT.md#protocol-providers) first.

Steps 1-7 make an agent work. Step 8 is what makes it reachable: an agent that
is defined, capable, and detected is still invisible in the UI until it has a
`AGENT_PICKER_META` entry.

---

## 1. Agent IDs (`src/shared/agentIds.ts`)

`AGENT_IDS` is the canonical list, and `AgentId` is derived from it. The [Supported Agents table](../../CLAUDE-AGENTS.md#supported-agents) names every id with its status; this guide does not copy the list.

**Adding a new agent:** Add the ID string to `AGENT_IDS`. Every `Record<AgentId, T>` then fails to compile until it has an entry. Tables keyed by plain `string` do not, so also read the [Feature Coverage Audit](../../PROVIDER-SUPPORT.md#feature-coverage-audit-what-ci-does-not-check).

### Related Metadata (`src/shared/agentMetadata.ts`)

```typescript
AGENT_DISPLAY_NAMES: Record<AgentId, string>       // Human-readable names
BETA_AGENTS: ReadonlySet<AgentId>                  // Agents showing "(Beta)" badge
AGENT_PICKER_META: Record<AgentId, Meta | null>    // Picker presentation, null = never offered
PICKABLE_AGENT_IDS: readonly AgentId[]             // Picker order, sorted by display name
AGENT_AUTOSELECT_ORDER: readonly AgentId[]         // Which provider a picker defaults to
getAgentDisplayName(agentId): string               // Get name with fallback
isBetaAgent(agentId): boolean                      // Check beta status
getAgentPickerMeta(agentId): Meta | null           // Description + brand color, or null
getAgentLoginCommand(agentId, customPath?, opts?)  // Re-auth command, or null; opts.remote picks remoteArgs
formatAgentLoginCommand(login, syntax?)            // Render it as a shell line
loginShellSyntaxFor(shellId, isWindows)            // 'posix' | 'fish' | 'powershell' | 'cmd'
```

**Provider pickers** all read `AGENT_PICKER_META`. The New Agent modal's
`SUPPORTED_AGENTS` re-exports `PICKABLE_AGENT_IDS`; the New Agent Wizard's
`AGENT_TILES` is derived from the record (name from `getAgentDisplayName`, pitch
and brand color from the entry); the Group Chat moderator dropdown renders those
same tiles filtered by what detection found installed. `null` withholds an agent
from all three - correct for `terminal` (internal) and `gemini-cli` (kept for
type and back-compat only). Because the record is keyed by `AgentId`, a new id
does not compile until that decision is made. Do NOT add a fourth hand-written
list of agent ids for a new picker; the three used to be hand-written, and Grok
and Qwen3 Coder shipped selectable in one of them and missing from the other two.

`PICKABLE_AGENT_IDS` sorts the record by display name, so all three surfaces show
the same alphabetical list and the record's key order carries no meaning - add a
new entry wherever it reads best. A picker that has to choose for the user reads
`AGENT_AUTOSELECT_ORDER` and takes the first entry that is installed; do NOT
default to `PICKABLE_AGENT_IDS[0]`, which is only ever "whatever sorts first".

Registering a provider also means drawing it: a `case` in `AgentLogo`
(`src/renderer/components/Wizard/screens/AgentSelectionScreen/components/AgentLogo.tsx`)
and a glyph in `AGENT_ICONS` (`src/renderer/constants/agentIcons.ts`). Without
the logo case the tile renders a blank fallback ring, and a test in
`AgentSelectionScreen/components.test.tsx` fails.

**Re-authentication commands** are keyed by `AgentId`, so adding an agent forces a decision about how it logs in. An entry carries `binary` + `args` (the line Maestro types into the re-authentication terminal) and an optional `followUp` for providers whose login only exists as a slash command inside their TUI (`gemini-cli`, `qwen3-coder`, `factory-droid`). An optional `remoteArgs` replaces `args` on an SSH remote (`codex` and `grok` use a device code there). `null` means the agent has no login flow of its own. `getAgentLoginCommand` returns `null` for unknown ids rather than guessing, because the result is executed in a shell. The consumer is `ReauthModal` (`src/renderer/components/ReauthModal.tsx`); do not hand-roll a second login-command table.

**The embedded login terminal is `LoginTerminal` (`src/renderer/components/LoginTerminal.tsx`), and every in-app login rides it.** It owns the spawn, typing the command once the shell is alive, the Copy Login URL row, and the exit report; `loginPtySessionId()` builds the routing key and `resolveLoginShell()` applies the never-WSL rule below. `ReauthModal` (providers), `GitHubLoginModal` (gh, behind Send Feedback) and `ProviderInstallModal` (installing a missing CLI) are the callers. A caller that needs to know when the login FINISHED appends `exitWithCommandStatus()` (`src/shared/agentMetadata.ts`) so the shell exits with the login's own code; cmd.exe gets `&& exit 0 || exit 1` because it expands `%ERRORLEVEL%` before the command runs. Do not copy the spawn effect into a new dialog.

**Five things about the login shell `ReauthModal` spawns are not optional, and every one of them was a bug first.**

1. **The command is typed on the shell's FIRST BYTE, not when the spawn resolves.** Over SSH the spawn resolves as soon as the local `ssh` client is running, seconds before the remote shell exists, and anything written into that gap is dropped - which is how a remote re-authentication came up as an empty box. The command is held in a ref until `process.onData` fires for that PTY, with an 8 second fallback for a shell that prints no prompt at all.
2. **Spawn and kill live in ONE effect.** Split across two, StrictMode's remount (cleanup, then re-run) killed the shell the first pass had just started while a `spawnStarted` boolean blocked the second pass from starting another, leaving a dead PTY nobody typed into. The guard is therefore a generation counter the cleanup resets, and every async continuation re-checks it, so a remount ends with exactly one live shell.
3. **Over SSH, no working directory is passed.** The shell exists only to run a login; it gains nothing from the project directory, and main turns `workingDirOverride` into a `cd` the remote runs first, so a stale or local-looking path kills the session before the login can start. Landing in the remote home directory is always safe. Never fall back to `session.cwd` on a remote.

4. **The command is submitted with CR, not LF.** That is what a real Enter key sends, and on Windows it is the only one that works: ConPTY passes LF through as Ctrl+J, which PSReadLine does not read as "run this line", so the login command sits on the prompt untyped forever. A Unix PTY maps CR to NL itself, so CR is correct everywhere.
5. **On Windows the login never runs in WSL, even when WSL is the default shell.** Agents are always spawned as native Windows processes - nothing in the spawn path goes through `wsl.exe` - so a login inside WSL writes credentials into the WSL home directory that the native agent never reads. The flow looks like it succeeded and fixes nothing. `ReauthModal` substitutes `powershell` for a `wsl` default; an SSH remote is exempt, since its shell belongs to the remote host. The same split decides quoting: `loginShellSyntaxFor()` maps the shell id to a dialect, and `formatAgentLoginCommand()` prefixes the call operator `&` for a quoted path in PowerShell, which otherwise parses a line starting with a quoted string as an expression and just echoes it. Agents install under `C:\Program Files\...`, so that is the common Windows case, not an edge case.
   A login shell that dies without printing anything also writes `[the login session ended]` into the terminal, because an empty box with no explanation is indistinguishable from a hang.

**The same dialog serves a login the user ASKED for, and `AuthOutage.initiatedBy` is the only thing that separates them.** `startManualReauth(sessionId)` (`src/renderer/stores/authOutageStore.ts`), behind the Command K entry **Re-authenticate Provider**, builds the same outage record `reportAuthFailure` does, on purpose: one login shell, one SSH resolution, one environment disclosure, one resume path, rather than two that drift. Only data differs - an `initiatedBy: 'user'` outage carries no provider error text and a roster with no lost tabs, so `ReauthModal` swaps its copy (nothing is stopped, no queue is held, the button says `Done` rather than `Resume Agent`). Claiming a recovery that did not happen is a lie the user has to go and disprove. Two rules keep the reuse honest. The flag **upgrades to `'failure'` and never back**, because credentials expiring while the user is signing in by hand really does block agents and the roster then has to be described truthfully (`reportAuthFailure` also backfills the `message`, which is the first real evidence of what broke). And `resolveAuthOutage` **skips `clearAgentError` for a healthy agent on a manual login**: that call forces the session to `'idle'`, which would report a turn still running in another tab as finished. An agent that IS in the error state still clears, manual login or not - its held queue has to be released either way.

**The sign-in URL needs a Copy button, because it cannot be read off the screen.** `findLoginUrl()` (`src/renderer/utils/loginUrl.ts`) scans a rolling tail of the login PTY's output and `ReauthModal` surfaces the match as `Copy Login URL`. Every part of that is load-bearing for the same reason: the URL is hundreds of characters of query string, the TUI soft-wraps it across several rows so it is not one selectable run of text, and a provider TUI with mouse tracking on eats the drag that would select it anyway - so without the button the user has no way to reach it and the login is abandoned. Three details in the scanner are decisions, not accidents. It strips ANSI first and REJOINS rows the terminal wrapped, since a newline inside a URL is formatting rather than content (a blank line is a real break and is kept, so following prose is never glued onto the link). It matches against an ALLOWLIST of sign-in hosts rather than taking any URL, because the same screen prints docs and status links and a Copy button that silently grabs the wrong one sends the user somewhere that cannot log them in. And it returns the LAST match, because a retried login prints a fresh URL and the earlier one is spent. Do not hand-roll a second URL scraper for a new provider - add its host to `LOGIN_URL_HINTS`.

**Testing that flow means faking the failure, not waiting for one.** The command
palette carries `Debug: Trigger Provider Re-auth` and a `(Cue pipeline)` variant,
which call `debug:simulateAuthExpiry` in the MAIN process. The handler emits the
real `agent:error` / `agent:authExpired` event rather than poking the renderer's
stores, so classification, the provider-scoped outage grouping, the modal, the
login PTY, and the resume that replays blocked turns all run exactly as they do
in production - anything that only works when a test reaches past the IPC
boundary is a bug this is meant to catch, not hide. Two payload details decide whether the
exercise proves anything: the interactive variant sends the FULL process id
(`{sessionId}-ai-{tabId}`), because that is what a real error carries and it is
how the failing tab is identified for replay, while the pipeline variant sends
the bare agent id on the separate channel Cue uses (its agents are spawned
outside the ProcessManager). Send a bare id down the interactive path and the
dialog opens and then resumes nothing, which looks like a passing test.

### Context Windows (`src/shared/agentConstants.ts`)

```typescript
DEFAULT_CONTEXT_WINDOWS: Partial<Record<AgentId, number>>; // Per-provider default. 0 means "unknown", not "use the fallback"
FALLBACK_CONTEXT_WINDOW = 200000; // Used when a provider has no entry
COMBINED_CONTEXT_AGENTS: ReadonlySet<AgentId>; // Agents with combined I/O context (codex, copilot-cli)
getContextWindowForAgent(agentId, snapshot?, selection?): number; // Runtime snapshot first, then the table, then the fallback
```

Read a window through `getContextWindowForAgent()`, not from the table. `grok` is `0` in the table: its window comes only from an account and model that were observed.

---

## 2. Agent Definitions (`src/shared/maestro-lib/providers/definitions.ts`)

`AGENT_DEFINITIONS` holds one `AgentDefinition` per agent: the binary, its arguments, and the argument builders.

```typescript
export type AgentDefinition = Omit<AgentConfig, 'available' | 'path' | 'capabilities'>;
```

`available`, `path`, `allPaths` and `capabilities` are filled in by detection. For every optional field of `AgentConfig`, when to set it, and what breaks without it, see the [Feature Coverage Audit](../../PROVIDER-SUPPORT.md#feature-coverage-audit-what-ci-does-not-check). This guide does not copy the interface.

### Configuration Options

Agent-specific UI settings using discriminated union types:

```typescript
// All options share BaseConfigOption { key, label, description }.
type AgentConfigOption =
	| {
			type: 'checkbox';
			key: string;
			label: string;
			description: string;
			default: boolean;
			argBuilder?: (value: boolean) => string[];
	  }
	| {
			type: 'text';
			key: string;
			label: string;
			description: string;
			default: string;
			argBuilder?: (value: string) => string[];
	  }
	| {
			type: 'number';
			key: string;
			label: string;
			description: string;
			default: number;
			argBuilder?: (value: number) => string[];
	  }
	| {
			type: 'select';
			key: string;
			label: string;
			description: string;
			default: string;
			options?: string[]; // Optional when dynamic is true
			dynamic?: boolean; // Fetched at runtime via discoverConfigOptions()
			optionLabels?: Record<string, string>; // Display text for option values
			argBuilder?: (value: string) => string[];
	  };
```

The `argBuilder` function converts the setting value to CLI arguments.

### Agent-Specific Examples

Four shapes that cover most CLIs. The definitions file has the rest.

**Claude Code** args: `['--print', '--verbose', '--output-format', 'stream-json']`

- No `batchModePrefix` - `--print` is part of base `args`
- fullAccessArgs: `['--dangerously-skip-permissions']` (not in the base args, so Standard and Read-Only turns never carry it)
- resumeArgs: `(id) => ['--resume', id]`
- readOnlyArgs: `['--permission-mode', 'plan']` plus one `--disallowedTools=` each for `Bash`, `PowerShell` and `Monitor`
- modelArgs: `(id) => ['--model', id]`

**Codex** args: `[]` (interactive mode has no base args)

- batchModePrefix: `['exec']`
- batchModeArgs: `['--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check']`
- jsonOutputArgs: `['--json']`
- resumeArgs: `(id) => ['resume', id]`
- readOnlyArgs: `['--sandbox', 'read-only', '--skip-git-repo-check']`
- modelArgs: `(id) => ['-m', id]`
- imageArgs: `(path) => ['-i', path]`
- workingDirArgs: `(dir) => ['-C', dir]`
- yoloModeArgs: `['--dangerously-bypass-approvals-and-sandbox']`

**OpenCode** args: `[]`

- batchModePrefix: `['run']`
- jsonOutputArgs: `['--format', 'json', '--thinking']`
- resumeArgs: `(id) => ['--session', id]`
- readOnlyArgs: `['--agent', 'plan']`, with `readOnlyEnvOverrides` denying that agent the shell, edits and subagents
- modelArgs: `(id) => ['--model', id]`
- imageArgs: `(path) => ['-f', path]`
- Note: No `promptArgs` - prompt is positional. `noPromptSeparator` is NOT set on OpenCode (it uses the default `--` separator; see comment in definitions.ts)

**Factory Droid** args: `[]`

- batchModePrefix: `['exec']`
- batchModeArgs: `['--skip-permissions-unsafe']`
- jsonOutputArgs: `['-o', 'stream-json']`
- resumeArgs: `(id) => ['-s', id]`
- readOnlyArgs: `['--disabled-tools=Execute']` (exec has no file-writing tools by default; this turns the shell off)
- modelArgs: `(id) => ['-m', id]`
- imageArgs: `(path) => ['-f', path]`
- workingDirArgs: `(dir) => ['--cwd', dir]`
- yoloModeArgs: `['--skip-permissions-unsafe']`
- noPromptSeparator: `true`

---

## 3. Capabilities (`src/shared/maestro-lib/providers/capabilities.ts`)

The type and its defaults are `AgentCapabilities` and `DEFAULT_CAPABILITIES` in `src/shared/types.ts`. The [Capability Reference](../../PROVIDER-SUPPORT.md#capability-reference) lists every field: its type, the code that reads it, and what breaks when it is wrong. This guide does not copy the interface.

### Capability Matrix (Pickable Agents)

A snapshot of the main fields (2026-12-27). `AGENT_CAPABILITIES` is the source of truth. Capabilities are keyed by provider id, so two agents of one provider always have the same values.

| Capability          | Claude | Codex | Antigravity | Copilot | Droid | Grok | Hermes | Kilo | OMP | OpenCode | Pi  | Qwen3 |
| ------------------- | :----: | :---: | :---------: | :-----: | :---: | :--: | :----: | :--: | :-: | :------: | :-: | :---: |
| Resume              |   Y    |   Y   |      Y      |    Y    |   Y   |  Y   |   N    |  Y   |  Y  |    Y     |  Y  |   Y   |
| Read-Only           |   Y    |   Y   |      Y      |    Y    |   Y   |  Y   |   N    |  Y   |  Y  |    Y     |  Y  |   Y   |
| Standard Permission |   Y    |   Y   |      N      |    N    |   Y   |  Y   |   Y    |  N   |  N  |    N     |  N  |   Y   |
| JSON Output         |   Y    |   Y   |      Y      |    Y    |   Y   |  Y   |   N    |  Y   |  Y  |    Y     |  Y  |   Y   |
| Session ID          |   Y    |   Y   |      Y      |    Y    |   Y   |  Y   |   N    |  Y   |  Y  |    Y     |  Y  |   Y   |
| Image Input         |   Y    |   Y   |      Y      |    Y    |   Y   |  N   |   Y    |  Y   |  Y  |    Y     |  Y  |   N   |
| Session Storage     |   Y    |   Y   |      Y      |    Y    |   Y   |  Y   |   N    |  Y   |  Y  |    Y     |  N  |   N   |
| Cost Tracking       |   Y    |   N   |      N      |    N    |   N   |  Y   |   N    |  Y   |  Y  |    Y     |  Y  |   N   |
| Usage Stats         |   Y    |   Y   |      Y      |    Y    |   Y   |  Y   |   N    |  Y   |  Y  |    Y     |  Y  |   Y   |
| Batch Mode          |   Y    |   Y   |      Y      |    Y    |   Y   |  Y   |   Y    |  Y   |  Y  |    Y     |  Y  |   Y   |
| Model Selection     |   Y    |   Y   |      Y      |    Y    |   Y   |  Y   |   Y    |  Y   |  Y  |    Y     |  Y  |   Y   |
| Slash Commands      |   Y    |   Y   |      Y      |    Y    |   N   |  N   |   N    |  Y   |  N  |    Y     |  N  |   N   |
| Thinking Display    |   Y    |   Y   |      Y      |    Y    |   Y   |  Y   |   N    |  Y   |  Y  |    Y     |  Y  |   Y   |
| Context Merge       |   Y    |   Y   |      Y      |    Y    |   Y   |  N   |   Y    |  Y   |  Y  |    Y     |  Y  |   Y   |
| Wizard              |   Y    |   Y   |      Y      |    Y    |   Y   |  Y   |   N    |  Y   |  N  |    Y     |  N  |   N   |
| Group Chat          |   Y    |   Y   |      N      |    Y    |   Y   |  N   |   N    |  Y   |  N  |    Y     |  N  |   N   |
| JSONL Output        |   N    |   Y   |      Y      |    Y    |   Y   |  Y   |   N    |  Y   |  Y  |    Y     |  Y  |   Y   |
| Combined Context    |   N    |   Y   |      N      |    Y    |   N   |  N   |   N    |  N   |  N  |    N     |  N  |   N   |
| Append Sys Prompt   |   Y    |   N   |      N      |    N    |   N   |  N   |   N    |  N   |  N  |    N     |  N  |   N   |
| Project Memory      |   Y    |   Y   |      N      |    N    |   N   |  N   |   Y    |  N   |  N  |    N     |  N  |   Y   |
| Extra Directories   |   Y    |   Y   |      Y      |    Y    |   N   |  N   |   N    |  N   |  N  |    N     |  N  |   N   |

### Access Functions

```typescript
getAgentCapabilities(agentId: string): AgentCapabilities
// Returns capabilities or DEFAULT_CAPABILITIES for unknown agents

hasCapability(agentId: string, capability: keyof AgentCapabilities): boolean
// Quick check for a single capability
```

---

## 4. Agent Detection (`src/main/agents/detector.ts`)

The `AgentDetector` class detects installed agents at runtime:

```typescript
class AgentDetector {
	setCustomPaths(paths: Record<string, string>): void; // User-configured paths
	async detectAgents(): Promise<AgentConfig[]>; // Detect all agents (cached)
	async getAgent(agentId: string): Promise<AgentConfig | null>; // One agent, without probing the rest
	async discoverModels(agentId: string, forceRefresh?, ...): Promise<string[]>; // Model discovery
	async discoverConfigOptions(agentId: string, optionKey: string, ...): Promise<string[]>; // Values for a dynamic select
	clearCache(): void; // Forget what was detected
}
```

Detection process:

1. Check the custom path first (user-configured in settings). A custom path that is not valid falls through to the next step
2. Probe the platform's known install locations (Homebrew, npm global, version managers, Windows install folders)
3. Fall back to PATH-based detection via `which`/`where`
4. List every installed copy in `allPaths` when there is more than one, so the user can choose
5. Cache the results, and mirror readiness into the capability snapshot store
6. Return `AgentConfig[]` with `available: boolean` and resolved `path`

Discovered models are cached separately, for 5 minutes by default.

### Path Probing (`src/shared/maestro-lib/launch/path-prober.ts`)

```typescript
checkCustomPath(customPath: string): Promise<BinaryDetectionResult>
probeWindowsPaths(binaryName: string): Promise<string | null>
probeUnixPaths(binaryName: string): Promise<string | null>
checkBinaryExists(binaryName: string): Promise<BinaryDetectionResult>
findAllBinaryPaths(binaryName: string): Promise<string[]>  // Every installed copy
getExpandedEnv(): NodeJS.ProcessEnv  // PATH with common binary locations
getExpandedEnvWithShell(): Promise<NodeJS.ProcessEnv>
```

---

## 5. Output Parsers (`src/shared/maestro-lib/parsers/`)

Each agent with `supportsJsonOutput` has a parser that normalizes its output into `ParsedEvent` objects.

### Parser Interface (`src/shared/maestro-lib/parsers/agent-output-parser.ts`)

```typescript
interface AgentOutputParser {
	readonly agentId: ToolType;

	parseJsonLine(line: string): ParsedEvent | null;
	parseJsonObject(parsed: unknown): ParsedEvent | null;
	isResultMessage(event: ParsedEvent): boolean;
	extractSessionId(event: ParsedEvent): string | null;
	extractUsage(event: ParsedEvent): ParsedEvent['usage'] | null;
	extractSlashCommands(event: ParsedEvent): AnnouncedSlashCommand[] | null;
	detectErrorFromLine(line: string): AgentError | null;
	detectErrorFromParsed(parsed: unknown): AgentError | null;
	detectErrorFromExit(exitCode: number, stderr: string, stdout: string): AgentError | null;

	// Optional hooks
	extractCallTiming?(raw: unknown): CallTimingSignal | null; // Token speed from the live stream
	extractNotice?(raw: unknown): string | null; // A provider notice to show beside the answer
	isProvisionalErrorNotice?(parsed: unknown): boolean; // An error the CLI can still recover from in this turn
	primeResumedSession?(resumeSessionId, baseline): void; // Totals at the start of a resumed turn
}
```

The [Feature Coverage Audit](../../PROVIDER-SUPPORT.md#feature-coverage-audit-what-ci-does-not-check) says when a provider needs each optional hook.

### ParsedEvent (Normalized Output)

The fields most parsers set. The interface in `agent-output-parser.ts` has the rest (subagent lineage, call usage, response phase, reported model) with a comment on each.

```typescript
interface ParsedEvent {
	type: 'init' | 'text' | 'tool_use' | 'result' | 'error' | 'warning' | 'usage' | 'system';
	sessionId?: string;
	text?: string;
	toolName?: string;
	toolCallId?: string; // Stable id used to merge running -> completed for the same call
	parentToolUseId?: string; // Set on activity spawned by a parent tool (e.g. Task subagents)
	toolState?: unknown;
	usage?: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens?: number;
		cacheCreationTokens?: number;
		contextWindow?: number;
		costUsd?: number;
		reasoningTokens?: number;
	};
	slashCommands?: AnnouncedSlashCommand[];
	isPartial?: boolean;
	isReasoning?: boolean;
	toolUseBlocks?: Array<{ name: string; id?; input? }>; // Tool calls inside a text event
	toolResultBlocks?: Array<{ toolName; toolCallId; toolState; parentToolUseId? }>; // Extra parallel results
	raw?: unknown;
}
```

### Thinking / Tool Log Contract (REQUIRED for new parsers)

Nonfatal provider diagnostics use `type: 'warning'` with `text`, not reasoning
or errors. `StdoutHandler` forwards them through the existing `stderr` channel,
so they remain visible with Thinking off and do not enter the final-answer
buffer or trigger error recovery. The CLI prints them to stderr without failing
the run. Codex `item.completed` items whose nested type is `error` use this path;
top-level errors and `turn.failed` remain failures.

Maestro renders reasoning as ephemeral cells whose lifecycle is governed by the
tab's `ThinkingMode` (`'off' | 'on' | 'sticky'`, defined in
`src/shared/types.ts`). Tool cells are always stored, and `showToolCalls` alone
decides whether they are drawn. **Every parser that surfaces reasoning or
tool activity MUST cooperate with this contract**, otherwise users will see
stale thinking cells leak past the final answer or process exit.

Concretely:

1. **Reasoning chunks**: Emit `ParsedEvent`s with `isReasoning: true`
   alongside `isPartial: true`. The dispatcher routes these to the
   `process:thinking-chunk` IPC channel; the renderer appends them to the
   target tab as `LogEntry { source: 'thinking' }`.
2. **Tool execution**: Emit tool-use events normally. The renderer appends
   them as `LogEntry { source: 'tool' }`.
3. **Final answer text**: Emit non-reasoning text events. The renderer
   appends them as `LogEntry { source: 'stdout' }`. Nonfatal diagnostics
   use `source: 'stderr'` and remain separate from the answer.

The renderer enforces the lifecycle in three coordinated places - parser
authors do **not** need to implement clearing logic, only the correct
`source` tagging:

| Clear point | Where                                                                                                   | Trigger                       | Effect (when `showThinking !== 'sticky'`)                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------- |
| Inline      | `src/renderer/hooks/session/useBatchedSessionUpdates.ts`                                                | New `stdout` chunk arrives    | Drops prior `thinking` entries                                                                 |
| Turn end    | `cleanupExitedTabLogs()`, called by `useAgentExitListener.ts`; Stop does the same in `turnInterrupt.ts` | The turn exits or is stopped  | Drops remaining `thinking` entries, and marks a tool call that is still running as interrupted |
| Manual      | `setTabThinkingMode()` in `src/renderer/services/tabThinkingMode.ts`                                    | User sets the mode to `'off'` | Drops stored `thinking` entries                                                                |

The rule itself is `logsKeptAtTurnEnd()` and `logsShownMidTurn()` in
`src/shared/types.ts`, so a hosted agent and a headless host apply the same one.

Sticky mode (`'sticky'`) opts out of all three clear points. Off mode
suppresses appending in the first place at the renderer's `onThinkingChunk`
listener.

### Streams vs cards: what may be appended to

A `LogEntry` is one of two things, and coalescing must tell them apart:

- **A stream** - `stdout` / `stderr` / `thinking` text arriving in chunks.
  Consecutive chunks coalesce into one entry so the transcript isn't one
  bubble per packet.
- **A self-contained card** - a `!` command's output, a retry-outage card, a
  session-recovery prompt, a tool call. Its text is owned by whoever created
  it and is updated by log id, never appended to.

Cards keep a **natural `source`**: a command-mode card is `source: 'stdout'`
because its body genuinely is terminal output. So `source` alone cannot tell
you whether appending is safe, and every site that assumed it could has
produced a bug - most recently agent replies being concatenated into a `!`
command's terminal output, because the card was the newest `stdout` entry when
the next chunk arrived (command mode runs _during_ a turn by design, so this
was near-certain rather than a rare race).

The rule lives in one place, `src/renderer/utils/logEntries.ts`:

- `isSelfContainedCard(entry)` - enumerates the card markers, plus the one
  card that has no marker: Claude's plan-limit banner, which arrives as plain
  `stdout` text and is recognized by `isClaudeLimitNotice()`
- `canAppendToLogEntry(entry, source)` - same source **and** not a card

Used by every coalescing site (`useBatchedSessionUpdates` for the AI tab and the
legacy `shellLogs` path, `useAgentThinkingListener`, and `turnInterrupt`). Callers keep
their own policy on top (the 500ms window, session-busy). **Adding a new card
kind:** add its marker to `isSelfContainedCard` and every site is correct by
construction.

**Adding a new agent:** make sure your parser tags reasoning deltas with
`isReasoning: true` and emits tool-use events through the standard
`tool_use` ParsedEvent type. Verify the tab transitions to `idle` cleanly
on exit by spot-checking that thinking cells disappear when
`showThinking === 'on'` and persist when `showThinking === 'sticky'` -
covered by `src/__tests__/renderer/hooks/useAgentListeners.test.ts`.

### Tool-Execution Pipeline (end to end)

Tool badges (the "Read", "Bash", "Task" cells with a running/completed/failed
state) flow through a single pipeline shared by every provider. A parser only
has to emit the right `ParsedEvent`; the main process dedups and forwards, and
the renderer merges and draws.

1. **Parse** (`src/shared/maestro-lib/parsers/agent-output-parser.ts` + each parser). A parser
   emits `ParsedEvent { type: 'tool_use', toolName, toolCallId?, toolState, parentToolUseId? }`.
   `toolState` carries `{ status: 'running' | 'completed' | 'failed' | 'error', input?, output? }`.
   `toolCallId` is the stable id that ties a later `completed`/`failed` event
   back to the earlier `running` one. `parentToolUseId` is set when the activity
   was spawned by a parent tool call (claude-code's `Task` subagents; see Phase 2)
   so the renderer can nest it.
2. **Dedup + emit** (`src/main/process-manager/handlers/StdoutHandler.ts`). On a
   `tool_use` event the handler emits a `tool-execution` event on the process
   manager. It keeps a per-process `emittedToolCallIds` Set so a `running` event
   is emitted once per `toolCallId`, unless it carries new output; the id is removed once the call reaches a
   terminal state, so a reused id is not suppressed. Events without a
   `toolCallId` (some providers) always emit and are attributed downstream by
   tool name.
3. **Forward over IPC** (`src/main/process-listeners/forwarding-listeners.ts`).
   A call id that is only a counter (`codex exec` restarts at `item_0` in every
   run) is made unique to its run first, with `turnScopedCallId()` in
   `src/shared/toolCallIds.ts`, since the renderer keeps rows as `tool-<id>`.
   The `tool-execution` event is sent to the renderer on the
   `process:tool-execution` channel and, for web-desktop parity, broadcast to
   connected web clients.
4. **Merge into tab logs** (`src/renderer/hooks/agent/internal/useAgentToolExecutionListener.ts`).
   The listener builds a deterministic log id `tool-${toolCallId}` and merges by
   id, so a `running` cell transitions in place to `completed`/`failed`. Without
   a `toolCallId` it attributes a finalizing event to the most recent still
   `running` entry of the same `toolName`, else appends a fresh entry. Tool
   events are recorded regardless of the `showToolCalls` setting. Visibility is a
   pure render concern: `TerminalOutput` reads `showToolCalls` alone and hides
   `source:'tool'` entries when it is off. **`showToolCalls` and the per-tab
   `showThinking` mode are independent** - the setting was briefly ANDed with
   `showThinking !== 'off'`, which made it impossible to read a reasoning chain
   without the tool noise. The two answer different questions: `showToolCalls`
   decides whether tool cells are DRAWN, `showThinking` decides how long
   `thinking` entries are RETAINED. Do not re-couple them. The Settings UI
   groups both under Default Thinking Mode, but the switch is never disabled.
   Tool entries stay stored in every Thinking mode, so turning `showToolCalls` on
   later shows the calls of past turns too.
5. **Render** (`src/renderer/components/TerminalOutput/components/LogItem.tsx` +
   `src/renderer/components/TerminalOutput/utils/toolSummaries.ts`). `LogItem`
   draws the tool badge and its status; `toolSummaries.ts` turns `toolState.input`
   into the short human summary (e.g. the path a `Read` opened). Child entries
   carrying `parentToolUseId` are grouped under their parent by
   `utils/groupSubagentToolLogs.ts` and collapse behind an expandable
   "N tool call(s)" toggle.

**Per-provider support matrix** (does the parser emit `tool_use` on the live
stream?):

| Provider        | Live tool badges | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-code`   | Yes              | Includes `tool_result` -> terminal state (Phase 1) and `Task` subagent nesting via `parentToolUseId` (Phase 2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `codex`         | Yes              | Emits `tool_use` from its JSONL stream, keyed by `payload.call_id` (`function_call`) or `item.id` (`command_execution`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `opencode`      | Yes              | `step_start` -> `tool_use` -> `step_finish` per step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `kilo`          | Yes              | Inherits the OpenCode parser                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `copilot-cli`   | Yes              | Emits `tool_use` from `--output-format json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `pi`            | Yes              | Emits `tool_use`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `omp`           | Yes              | Inherits the Pi parser                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `qwen3-coder`   | Yes              | Inherits the Claude parser                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `antigravity`   | Yes              | `step_update` steps of type `tool`, keyed by `step_index`; lifecycle word (`ACTIVE`/`DONE`) is mapped onto the `{status,input,output}` badge shape                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `grok`          | Yes (1.x)        | Headless `streaming-json`: grok 1.x emits `tool_call` / `tool_call_update` keyed by `toolCallId` (0.2.93 emitted none). The ACP route (`src/shared/maestro-lib/grok/acp-events.ts`) feeds the same badges through `StdoutHandler.handleNormalizedEvent`. No Grok version is qualified                                                                                                                                                                                                                                                                                                              |
| `factory-droid` | No               | The `-o stream-json` stream Maestro consumes carries only `system`/`message`/`completion`/`error` objects; tool activity is folded into the assistant `message.text` rather than emitted as distinct events. Structured tool events exist only in droid's separate `debug` (SSE) and `jsonrpc` formats, which are a different transport than the JSONL parser reads. To wire this up: capture real `-o stream-json` lines from a `droid` build that forces a tool call and, if a `tool_call`/`tool_result` object appears, extend `factory-droid-output-parser.ts` to emit `tool_use` ParsedEvents |
| `hermes`        | No               | Plain-text output on the CLI, so there is no parser. Its native transport reports tools (see [Native Harness Control](NATIVE-HARNESS-CONTROL.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

This table is about each CLI stream. An ACP turn has its own parser, `src/shared/maestro-lib/harness/acp/output-parser.ts`, and shows `tool_call` / `tool_call_update` as badges for any provider that runs on it.

**AskUserQuestion (Phase 3).** claude-code's `AskUserQuestion` tool is not
answered through this display pipeline but through the permission relay
(`src/main/permission-relay/`): when running interactively in standard
permission mode, the relay recognizes `AskUserQuestion`, surfaces the question
options in the permission prompt UI, and returns the user's selection as the
tool answer. See that directory and the Phase 3 doc for the answer-delivery
contract.

### Parser Implementations

| Parser                     | File                             | Agent Output Format                                |
| -------------------------- | -------------------------------- | -------------------------------------------------- |
| `ClaudeOutputParser`       | `claude-output-parser.ts`        | Stream-JSON events (type: system/assistant/result) |
| `CodexOutputParser`        | `codex-output-parser.ts`         | JSONL (thread.started, item.\*, turn.completed)    |
| `OpenCodeOutputParser`     | `opencode-output-parser.ts`      | JSONL (step_start, text, tool_use, step_finish)    |
| `KiloOutputParser`         | `kilo-output-parser.ts`          | Extends `OpenCodeOutputParser`                     |
| `FactoryDroidOutputParser` | `factory-droid-output-parser.ts` | Stream-JSON (system, message, completion, error)   |
| `CopilotOutputParser`      | `copilot-output-parser.ts`       | JSONL (`assistant.*`, `tool.*` events)             |
| `PiOutputParser`           | `pi-output-parser.ts`            | JSONL from `--mode json`                           |
| `OmpOutputParser`          | `omp-output-parser.ts`           | Extends `PiOutputParser`                           |
| `QwenOutputParser`         | `qwen-output-parser.ts`          | Extends `ClaudeOutputParser` (stream-json)         |
| `GrokOutputParser`         | `grok-output-parser.ts`          | JSONL (thought, text, tool_call, end)              |
| `AntigravityOutputParser`  | `antigravity-output-parser.ts`   | Stream-JSON (`step_update`, `result`)              |

A parser is registered in two places: `initializeOutputParsers()` in `index.ts`, and `PARSER_CONSTRUCTORS` in `parser-factory.ts`. `createOutputParser(agentId)` reads the second and gives each process its own instance, so one turn's parser state never reaches another. CI checks only the first.

### Registry Functions

```typescript
registerOutputParser(parser: AgentOutputParser): void
getOutputParser(agentId: ToolType | string): AgentOutputParser | null
hasOutputParser(agentId: ToolType | string): boolean
getAllOutputParsers(): AgentOutputParser[]
```

### Initialization

`initializeOutputParsers()` runs once at startup (`src/main/ipc/bootstrap/index.ts`; the standalone Cue engine in the CLI calls it too):

```typescript
import { initializeOutputParsers } from './parsers';
initializeOutputParsers(); // Clears the registry, then registers every parser
```

---

## 6. Error Pattern System (`src/shared/agentErrorPatterns.ts`)

Regex-based error detection for agent output. Each agent has patterns organized by error type.

There is ONE bank, and it lives in `shared/` because both processes classify agent output: main parses streaming stdout/stderr through it, and the wizard classifies a finished run through it. `src/main/parsers/error-patterns.ts` is the main-process face of the same module - identical API, plus the logger the shared file cannot import. Import that path from main code and `shared/agentErrorPatterns` from renderer code; both reach the same registry object.

Do NOT start a second bank. The wizard used to carry its own copy of about twenty patterns, which drifted behind this one and told every user to run `claude login` whichever provider had actually failed.

An error `message` here names WHAT failed and stops there. The remedy belongs to whichever surface shows it, because only that surface knows the credential: an agent authenticating with `ANTHROPIC_API_KEY`, a gateway `ANTHROPIC_BASE_URL`, and a Bedrock agent all produce `auth_expired` output, and none of them is repaired by a login command. See `classifyCredentialKind()` in `src/shared/providerAuthIdentity.ts`, which is what `ReauthModal` gates its login terminal on.

### Error Types

```typescript
type AgentErrorType =
	| 'auth_expired' // API key invalid, token expired
	| 'token_exhaustion' // Context window full
	| 'rate_limited' // Too many requests
	| 'network_error' // Connection failed
	| 'agent_crashed' // Process exited unexpectedly
	| 'agent_not_installed' // Provider CLI not on PATH, or its runtime (Node) missing
	| 'permission_denied' // Lacks required permissions
	| 'session_not_found' // Session deleted or invalid
	| 'hitl_gate' // Playbook reached a human review marker
	| 'unknown'; // Unrecognized error
```

### Error Pattern Structure

```typescript
interface ErrorPattern {
	pattern: RegExp; // Regex to match
	message: string | ((match: RegExpMatchArray) => string); // User message (can use captures)
	recoverable: boolean; // Can recover without user intervention
}

type AgentErrorPatterns = { [K in AgentErrorType]?: ErrorPattern[] };
```

### Registered Patterns

Every provider with an output parser has a bank; `agent-completeness.test.ts` fails for one that does not. `terminal`, `hermes` and `gemini-cli` have none.

| Bank                                                             | Examples of what it matches                                                                             |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `claude-code`                                                    | OAuth expiry, prompt too long (with token counts), 529 overload, session not found                      |
| `codex`                                                          | API key, 429 rate limit, usage limit, context length                                                    |
| `opencode`, `kilo`                                               | provider not found, fuzzysort, panic                                                                    |
| `factory-droid`                                                  | FACTORY_API_KEY missing, autonomy level                                                                 |
| `copilot-cli`, `antigravity`, `grok`, `qwen3-coder`, `pi`, `omp` | Login, rate limit, context and network failures in each CLI's own words                                 |
| SSH (cross-agent)                                                | Permission denied (publickey), host key verification, command not found, broken pipe, shell parse error |

### Dynamic Error Messages

Some patterns use capture groups for rich error messages:

```typescript
{
	pattern: /prompt.*too\s+long:\s*(\d+)\s*tokens?\s*>\s*(\d+)\s*maximum/i,
	message: (match) => {
		const actual = parseInt(match[1], 10).toLocaleString('en-US');
		const max = parseInt(match[2], 10).toLocaleString('en-US');
		return `Prompt is too long: ${actual} tokens exceeds the ${max} token limit.`;
	},
	recoverable: true,
}
```

### Plan-limit notices arrive as a successful `result`, not an error

Claude Code reports a hit plan limit in the `result` field of a `stream-json`
result event ("You've hit your session limit - resets 11:40am (America/Chicago)",
legacy "Claude AI usage limit reached|1755500000"). A result event is the CLI's
own end-of-turn envelope, so it carries no `error` field: without special
handling the notice renders as an ordinary assistant reply, the turn looks
successful, and Agent Resilience never sees a failure to retry.

`isClaudeLimitNotice(text)` is the gate for that branch in
`ClaudeOutputParser.detectError()`. It is anchored at the start of the string and
length-capped on purpose - a result body is normal assistant prose, and agents
working on Maestro discuss rate limits constantly, so running the whole result
through the pattern bank would turn a normal answer into a phantom failure. Keep
the CLI's own wording as the error message rather than the generic pattern text:
it names which limit was hit and when it resets, which is exactly what
`tokenExhaustionResetAt()` in `src/shared/retryClassification.ts` parses to
schedule the retry. That parser accepts a wall-clock reset only when the notice
names its own IANA zone; a bare "resets at 3pm" stays unparseable and falls back
to the hourly poll.

`src/maestro-p/tui-driver.ts` matches the same banner from the TUI's painted
output with `LIMIT_REGEX`, which is line-anchored for the same reason.

### Usage Functions

```typescript
getErrorPatterns(agentId: ToolType | string): AgentErrorPatterns
// Get patterns for agent. Returns {} for unknown agents.

matchErrorPattern(patterns: AgentErrorPatterns, line: string, options?): { type, message, recoverable } | null
// Match line against patterns. Checks types in priority order.

matchSshErrorPattern(line: string): { type, message, recoverable } | null
// Match against SSH-specific patterns. Call for SSH sessions IN ADDITION to agent patterns.

getSshErrorPatterns(): AgentErrorPatterns
// Get the SSH error patterns object.
```

---

## 7. Session Storage (`src/main/storage/`)

Per-agent session storage for reading historical conversations.

### Expected transcript-read failures (`src/main/utils/session-read-errors.ts`)

Provider transcripts under `~/.claude/projects`, `~/.codex/sessions`, etc. belong
to the agent CLI, not to Maestro. Any code that reads a transcript it merely
_discovered_ on disk must classify environmental failures instead of reporting
them, or one unreadable tree pages a Sentry event per file per refresh
(MAESTRO-W9, MAESTRO-YG/YH/YJ):

```typescript
import { isExpectedSessionReadError } from '../utils/session-read-errors';

try {
	const content = await fs.readFile(filePath, 'utf-8');
	// ...
} catch (error) {
	if (error instanceof RangeError) {
		logger.warn('Session file too large to parse', LOG_CONTEXT, { filePath });
	} else if (isExpectedSessionReadError(error)) {
		logger.warn('Session file not readable', LOG_CONTEXT, { filePath, error });
	} else {
		captureException(error); // genuine fault, keep reporting
	}
	return null;
}
```

Covers `EACCES`, `EPERM`, `ENOENT`, `ENOTDIR`, `EISDIR`, `EBUSY`. Do NOT widen it
to codes that indicate a Maestro bug (`EMFILE` means we leaked descriptors).
Pair it with the `RangeError` carve-out for oversized files - they are separate
boundaries. When quieting one call site, grep the whole file for other
`captureException` calls on the same failure path (an outer `fs.stat` catch
usually needs the same guard).

### Storage Interface (`src/main/agents/session-storage.ts`)

```typescript
interface AgentSessionStorage {
	readonly agentId: ToolType;

	listSessions(projectPath, sshConfig?, accountDir?, observer?): Promise<AgentSessionInfo[]>;
	listSessionsPaginated(projectPath, options?, sshConfig?): Promise<PaginatedSessionsResult>;
	readSessionMessages(projectPath, sessionId, options?, sshConfig?): Promise<SessionMessagesResult>;
	searchSessions(
		projectPath,
		query,
		searchMode,
		sshConfig?,
		accountDir?
	): Promise<SessionSearchResult[]>;
	getSessionPath(projectPath, sessionId, sshConfig?, accountDir?): string | null;
	deleteMessagePair(
		projectPath,
		sessionId,
		userMessageUuid,
		fallbackContent?,
		sshConfig?,
		accountDir?
	): Promise<DeleteMessagePairResult>;
}
```

`accountDir` is the provider's state folder for the agent's account. Honor it: a storage that always reads the default folder shows another account's sessions.

### Base Class (`src/main/storage/base-session-storage.ts`)

`BaseSessionStorage` provides shared logic:

- `listSessionsPaginated()` - Cursor-based pagination over `listSessions()`
- `searchSessions()` - Full-text search with configurable mode (title/user/assistant/all)
- `paginateSessions()` - Static helper for cursor pagination
- `applyMessagePagination()` - Static helper for message pagination (load from end)
- `extractMatchPreview()` - Static helper for search result preview snippets
- `resolveSearchMode()` - Static helper for mode-specific result filtering

Subclasses must implement:

- `listSessions()` - Agent-specific session discovery
- `readSessionMessages()` - Agent-specific message loading. Collect a page with `MessagePageCollector`
- `getSessionPath()` - Agent-specific path resolution
- `deleteMessagePair()` - Agent-specific message deletion

`getSearchableMessages()` has a default that reads every message. Override it when the history is large or a faster read exists.

### Storage Implementations

Paths are the default account's. The root follows the agent's account folder where the provider has one.

| Storage                      | File                               | Session Location                                                     | Format                                                |
| ---------------------------- | ---------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------- |
| `ClaudeSessionStorage`       | `claude-session-storage.ts`        | `~/.claude/projects/<encoded-path>/`                                 | Stream-JSON JSONL                                     |
| `CodexSessionStorage`        | `codex-session-storage.ts`         | `~/.codex/sessions/YYYY/MM/DD/`                                      | JSONL events, `.jsonl.zst` when Codex compressed them |
| `OpenCodeSessionStorage`     | `opencode-session-storage.ts`      | `~/.local/share/opencode/opencode.db` (v1.2+) or `storage/` (legacy) | SQLite (or legacy JSON)                               |
| `KiloSessionStorage`         | `kilo-session-storage.ts`          | `~/.local/share/kilo/kilo.db`                                        | Extends `OpenCodeSessionStorage`                      |
| `FactoryDroidSessionStorage` | `factory-droid-session-storage.ts` | `~/.factory/sessions/<encoded-path>/`                                | JSONL + settings.json                                 |
| `CopilotSessionStorage`      | `copilot-session-storage.ts`       | `~/.copilot/session-state/<session-id>/`                             | `events.jsonl` + `workspace.yaml`                     |
| `OmpSessionStorage`          | `omp-session-storage.ts`           | `~/.omp/agent/sessions/<cwd-slug>/`                                  | JSONL. Local only                                     |
| `GrokSessionStorage`         | `grok-session-storage.ts`          | `~/.grok/sessions/<percent-encoded-cwd>/<session-uuid>/`             | `summary.json`, `chat_history.jsonl`, `usage.json`    |
| `AntigravitySessionStorage`  | `antigravity-session-storage.ts`   | `~/.gemini/antigravity-cli/`                                         | SQLite with protobuf steps. Local only                |

### Parse Cache (`src/main/storage/session-info-cache.ts`)

`listSessions()` is enumerate-then-parse for every storage, and the parse is the
expensive half: a heavy Claude user is 5+ GB of JSONL across ~14k transcripts,
which is why the Cost & Tokens dashboard used to take ~15 seconds to render every
single time. `SessionInfoCache` caches the parsed `AgentSessionInfo` keyed by a
`mtimeMs + size` fingerprint, so only new or grown transcripts are re-read.
Enumerating and stat-ing all 14k files costs under 100ms.

Use it instead of hand-rolling another mtime map (there are already several):

```typescript
const files = await this.statProjectSessionFiles(projectDir); // readdir + stat
const sessions = await getSessionInfoCache(this.agentId).resolve(
	projectDir, // scope: one cache file per project folder
	files.map((f) => ({ key: f.filePath, fingerprint: fileFingerprint(f.sizeBytes, f.mtimeMs) })),
	(ref) => parseSessionFile(...), // only called on a miss; null = skip, not cached
	{ prune: true } // ONLY when refs cover the whole scope (never for one page)
);
```

Rules:

- Attach mutable metadata (origin, starred, session name) AFTER `resolve()`. It
  lives in `originsStore` and changes without the transcript changing, so a
  fingerprint would never catch it.
- Returned infos are the cached objects: spread them, never mutate in place.
- Bump `SESSION_INFO_CACHE_VERSION` when `AgentSessionInfo` gains a field, or
  cached entries will come back missing it.
- Tests: `setSessionInfoCacheForTest(agentId, new SessionInfoCache(agentId, tmpDir))`
  in `beforeEach`, or fixtures that reuse one path + stats while varying content
  will (correctly) hit the cache.

Used by the Claude, Codex, Copilot, Factory Droid, OMP and Antigravity storages.
The OpenCode, Kilo and Grok storages do not use it.

### Registry Functions

```typescript
registerSessionStorage(storage: AgentSessionStorage): void
registerAgentSessionStorage(toolType: ToolType, storageOf: (agent) => AgentSessionStorage): void
getSessionStorage(subject: ToolType | string | SessionStorageAgent): AgentSessionStorage | null
hasSessionStorage(agentId: ToolType | string): boolean
getAllSessionStorages(): AgentSessionStorage[]
```

A provider whose conversations can be found only through one agent (`acp`) registers a
factory with `registerAgentSessionStorage()`. Pass the agent to `getSessionStorage()`. The
bare id `acp` answers null, so a scan over all providers never starts an agent's process.

### Initialization

```typescript
import { initializeSessionStorages } from './storage';
// Registers every storage. Called once at startup by src/main/ipc/bootstrap/index.ts
initializeSessionStorages({
	claudeSessionOriginsStore: store, // Optional: for session names/starred status
});
```

### AgentSessionInfo (Session Metadata)

```typescript
interface AgentSessionInfo {
	sessionId: string;
	projectPath: string;
	timestamp: string; // ISO date of creation
	modifiedAt: string; // ISO date of last modification
	firstMessage: string; // First user message (truncated)
	messageCount: number;
	sizeBytes: number;
	costUsd?: number; // Only for agents with cost tracking
	inputTokens: number;
	outputTokens: number;
	reasoningTokens?: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	byModel?: ModelTokenUsage[]; // Tokens split by model, for the usage dashboards
	speed?: TokenSpeedBucket[]; // Token speed samples, when the transcript times its calls
	durationSeconds: number;
	origin?: 'user' | 'auto' | 'relay'; // How session was created
	sessionName?: string; // Custom name (if set)
	starred?: boolean; // Starred status
}
```

---

## Adding a New Agent (Checklist)

First decide whether the agent needs its own provider at all: see [Protocol Providers](../../PROVIDER-SUPPORT.md#protocol-providers). This list is the short form. The full one, with what CI does and does not check, is [Adding a New Agent](../../PROVIDER-SUPPORT.md#adding-a-new-agent).

1. **Add ID** to `AGENT_IDS` in `src/shared/agentIds.ts`
2. **Add display name** to `AGENT_DISPLAY_NAMES`, and optionally `BETA_AGENTS`, in `src/shared/agentMetadata.ts`
3. **Add definition** to `AGENT_DEFINITIONS` in `src/shared/maestro-lib/providers/definitions.ts`
4. **Add capabilities** to `AGENT_CAPABILITIES` in `src/shared/maestro-lib/providers/capabilities.ts`
5. **Add context window** to `DEFAULT_CONTEXT_WINDOWS` in `src/shared/agentConstants.ts`, and `COMBINED_CONTEXT_AGENTS` if input and output share one window
6. **Add a picker decision and a login command** to `AGENT_PICKER_META` and `AGENT_LOGIN_COMMANDS` in `src/shared/agentMetadata.ts`
7. **Draw the logo and the glyph** in `AgentLogo.tsx` and `src/renderer/constants/agentIcons.ts`
8. **Create output parser** in `src/shared/maestro-lib/parsers/<agent>-output-parser.ts`, and register it in both `index.ts` and `parser-factory.ts` there
9. **Add error patterns** in `src/shared/agentErrorPatterns.ts` (required when there is a parser)
10. **Create session storage** in `src/main/storage/<agent>-session-storage.ts`, register in `src/main/storage/index.ts`
11. **Declare provider translation support or its explicit limits** using the [Provider Translation Contract](../../PROVIDER-SUPPORT.md#provider-translation-contract): native import/export, memory/resource discovery, reversible incremental sync, recovery, and directional/versioned resume evidence. Reuse the maestro-lib translation operation for CLI and UX; History-reader support alone does not certify conversion.

### Provider translation implementation

Reuse `src/shared/maestro-lib/translation/index.ts`: `TranslationRegistry`, `TranslationAdapter`, `planTranslation`, `applyTranslation`, `recoverTranslation`, `reconcileConversation`, `collectTranslationResources` and `planResourceProjections`. Register native adapters in `translation/adapters.ts` and keep versions/directions in renderer-safe `translation/support.ts`; the provider picker reads the same declarations. The canonical atomic writer and Codex RPC now live in `maestro-lib/storage/` and `maestro-lib/codex/`; existing main imports are compatibility exports, not separate implementations. Native History parsers share `parseNativeLines` without using flattened display messages as transport.

Adapters declare `minVersion` and `testedVersions`; directions declare `sourceMinVersion`, `destinationMinVersion`, `sourceTestedVersions` and `destinationTestedVersions`. Reuse `translationVersionLimitation()` for every version check. Invalid semver and versions below the minimum block with `unknown-version`; versions at or above the minimum outside the tested list warn with `untested-version`, naming the installed and tested versions. Untested versions keep a plan unverified even for a certified direction. Record/schema validation remains unchanged.

Shared native extraction blocks duplicate calls/results, results preceding their calls, missing tool linkage and invalid tool message roles. Preserve parallel-call ordering and original bytes; never replay tools or reorder history to force a native projection.

The host `src/main/provider-translation-service.ts` resolves actual accounts, versions, local project ownership and live source processes. `window.maestro.agents.translateProvider` carries `TranslationRequest` actions `plan/apply/status/recover/rollback`; Edit Agent and CLI remote updates both use `src/renderer/services/providerTranslation.ts`. Persist only migration references, minimal native mappings and queue provenance on Session; private raw archives/checkpoints stay in app-local `provider-translations`. Preserve `providerSessions`, all tabs/histories, drafts and queue, and hold new turns through staging/commit recovery. `commitTranslationSession` rejects changed native source IDs in open/closed tabs and the saved inventory before returning the new agent state; already applied destination mappings remain idempotent.

Knowledge projection is project scope plus exact selected user resources. Use the shared launch binding and existing Memory Viewer; exclude global generated memory, credentials and account databases. Skills/subagents retain original bytes and unsupported execution metadata with limitations, and incompatible definitions are not installed natively. Every declared direction remains unverified overall. Live checks on 2.1.302/0.163.0 and 2.1.358/0.180.0 verified native conversation recall and carried resource reads; execution continuity and repeated incremental synchronization remain uncertified. See [the full contract and adapter example](../../PROVIDER-SUPPORT.md#provider-translation-contract).

Native writes/injection reuse `assertTranslationTarget` to reject parent symlink escapes. Resource collection archives links to unselected bodies without importing them. The journal's staged `destinationObserved` hashes survive commit recovery; later native edits/turns must not become the imported baseline. The host requires recovery/rollback of unfinished operations before a new plan/apply and resolves status from the persisted operation ID.

Recovery/rollback cannot replace a different current operation; explicit historical IDs remain inspectable through status. A committed journal cannot be rolled back even after a later provider switch. Import channels reuse `buildAgentEnvironment` for destination defaults/settings/credentials and pin the planned account root, rather than inheriting source-specific session overrides. Open the channel only for ready plans with no limitations or accepted warnings; a certified complete plan needs no acceptance flag.

`applyTranslation` also guards library retries: committed journals return their saved result without writes; other non-planned states or existing mappings/writes refuse replay and retain the journal for recovery/rollback. Host gating alone is insufficient for direct library callers.

The host preserves a reviewed `planId` when the refreshed fingerprint matches. Apply retries inspect that durable journal before opening a native channel: only the current, settled commit returns its saved result; historical commits, unfinished staging and unconfirmed creation intents cannot start a new import.

Resource bodies, native projections and discovery indexes share journaled staging in `translation/transaction.ts`. Persist `created: false` before attempting exclusive creation and confirm ownership only after it succeeds; rollback refuses unowned collisions, including dangling links. Archive writes and journal reloads validate and retain projection, resource-write and native-mapping backups; direct library rollback validates every backup hash before any target mutation. Validate absent rollback paths against the selected root; backups restore missing files only for journaled deletions, preserving later user deletions. Migration requests have longer CLI/web response deadlines than settings edits; a timeout requires migration status inspection, not a claim that the operation was undone.

The shared renderer client resumes deferred switches after source turns settle and after reload, including clean plans without a warning-acceptance flag. Preserve the original acceptance and verification state; match complete `canonicalJson` limitations, including tab, artifact, severity and message. Replan the completed source and require review of changed evidence or legacy code/artifact-only acceptance before apply.

Native transcript reads and source rechecks also reuse `assertTranslationTarget` against approved account roots. Return-trip managed knowledge must remain project-local; managed bodies and owned native projections cannot follow links outside their roots. Keep managed collection limitations in the plan and archive links without importing unselected memory bodies.

TypeScript enforces completeness for `Record<AgentId, T>` types only. For every other provider table, read the [Feature Coverage Audit](../../PROVIDER-SUPPORT.md#feature-coverage-audit-what-ci-does-not-check).

---

## Process Management

Agent processes are spawned and managed by `ProcessManager` (`src/main/process-manager/ProcessManager.ts`, re-exported from `src/main/process-manager/index.ts`). The `process:*` IPC handlers are registered in `src/main/ipc/handlers/process.ts`; the spawn itself is `src/main/ipc/handlers/process/handle-spawn.ts`.

### Spawn Flow

1. Renderer calls `window.maestro.process.spawn(config)`
2. `handle-spawn.ts` resolves the agent config (custom path, args, env vars), the permission mode, and the transport (CLI, native, Codex app-server)
3. It builds the arguments with the agent's argument builders, delivers the system prompt, and wraps the launch for SSH when the agent has a remote
4. It refuses a turn it cannot run as asked, for example Native over SSH, or Standard permission with no approval channel
5. `ProcessManager.spawnChecked()` starts it. `ProcessManager.spawn()` picks the spawner: native protocol, Codex app-server, PTY, or child process
6. `StdoutHandler` runs the output through the agent's parser and emits events
7. The listeners in `src/main/process-listeners/` forward those events to the renderer via `safeSend()`

Other features start agents without this handler (tab naming, group chat, Cue, the CLI). See [Where a Provider Process Starts](../../PROVIDER-SUPPORT.md#where-a-provider-process-starts).

### Key IPC Channels

The preload API is `src/main/preload/process.ts`.

| Channel                  | Direction | Purpose                              |
| ------------------------ | --------- | ------------------------------------ |
| `process:spawn`          | R -> M    | Start agent process                  |
| `process:kill`           | R -> M    | Kill process by session ID           |
| `process:write`          | R -> M    | Write to process stdin               |
| `process:interrupt`      | R -> M    | Stop the running turn                |
| `process:steer`          | R -> M    | Add a message to the running turn    |
| `harnessControl:respond` | R -> M    | Answer a native approval or question |
| `process:data`           | M -> R    | Answer text                          |
| `process:thinking-chunk` | M -> R    | Reasoning text                       |
| `process:tool-execution` | M -> R    | Tool use events for UI display       |
| `process:session-id`     | M -> R    | The provider's own session id        |
| `process:slash-commands` | M -> R    | Commands the provider advertised     |
| `process:usage`          | M -> R    | Token/cost statistics                |
| `process:stderr`         | M -> R    | Diagnostics                          |
| `process:exit`           | M -> R    | Process exit notification            |
| `agent:error`            | M -> R    | Structured error notification        |
| `process:ssh-remote`     | M -> R    | SSH remote connection info           |

### ProcessConfig (Spawn Request)

`ProcessConfig` in `src/main/process-manager/types.ts` extends `BaseProcessConfig` in `src/shared/processConfigTypes.ts`. Read the field comments there; this guide does not copy the interface. Three things to know:

- `toolType` is `string`, not `ToolType`.
- `args` is final. Resume, model, read-only and custom-path handling happen in `handle-spawn.ts` before the config reaches `ProcessManager.spawn()`.
- `harnessControlMode`, `nativeAcpArgs` and `nativeRpcProtocol` / `nativeRpcArgs` select a native transport. `ProcessManager` keeps `args` beside them because a failed native setup can fall back to the CLI (see [Native Harness Control](NATIVE-HARNESS-CONTROL.md)).

## Commonly-reimplemented functions: ACP, Codex and Antigravity

These lines are part of the "Commonly-reimplemented functions" index in `CLAUDE.md`. They live here because `CLAUDE.md` is loaded into every session and has a size budget. The same rules apply: one line per entry, symbols and paths only, and the full entry under the same title in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md). `npm run docs:verify` checks these lines together with the `CLAUDE.md` index.

#### Spawning and stopping agents (process, SSH, env, prompts)

- **A tool call id that is unique to its turn:** `turnScopedCallId(id, scope)` in `src/shared/toolCallIds.ts`.
- **Project memory and files a switched agent's provider must be told about:** `buildProjectKnowledge()`, `bindProjectKnowledge()`, `projectKnowledgePrompt()` in `src/shared/maestro-lib/translation/knowledge-binding.ts`; `resolveProjectMemory()` in `src/shared/maestro-lib/translation/resources.ts`
- **Args an env var switches on or off (Claude's `Monitor` denial), and the env a spawn inherits:** `envGatedArgs` on the agent definition, `applyAgentConfigOverrides()`, `gatedDefaultEnvVars()`, `inheritedSpawnEnv()` in `src/shared/maestro-lib/launch/agent-args.ts`
- **Spawning an agent turn that keeps the computer awake until it exits:** `spawnTurn()`, `holdAwakeForTurn()` in `src/main/ipc/handlers/process/spawn-turn.ts`
- **Saving an agent's resolved Claude mode (`claudeInteractive`) from a process id:** `writeClaudeInteractiveState()` in `src/main/ipc/handlers/process/persist-claude-interactive-mode.ts`; `agentIdFromProcessSessionId()` in `src/renderer/hooks/agent/internal/useOwnedSessionGate.ts`

#### Providers, accounts, and auth

- **Continuing the provider session of a wizard's previous message:** `wizardSessionToResume()`, `recordWizardTurn()` in `src/renderer/utils/wizardContinuation.ts`
- **A provider that belongs to an Encore Feature (`acp`):** `enabledProviderIds()`, `enabledProviders()`, `isProviderEnabled()`, `providerDisabledReason()` in `src/shared/providerEncoreGate.ts`; `usePickableProviderIds()` in `src/renderer/hooks/agent/usePickableProviderIds.ts`
- **Known ACP agents, and the `acpPresetId` an agent may store:** `ACP_PRESETS`, `getAcpPreset()`, `acpPresetDescription()`, `acpPresetLaunchFields()`, `acpPresetIdFor()`, `acpPresetProblem()` in `src/shared/acp/presets.ts`
- **The protocol steps of an ACP turn:** `connectAcpClient()`, `initializeAcpAgent()`, `openAcpSession()`, `submitAcpPrompt()`, `cancelAcpPrompt()` in `src/shared/maestro-lib/harness/acp/client.ts`; `askAcpPermission()` in `src/shared/maestro-lib/harness/acp/interactions.ts`
- **The permission mode of an `acp` turn (answers, Read-Only mode):** `decideAcpPermission()` in `src/shared/maestro-lib/harness/acp/interactions.ts`; `applyAcpTurnMode()`, `AcpSessionMode` in `src/shared/maestro-lib/harness/acp/session-mode.ts`
- **The images of an ACP prompt:** `acpImageBlocks()` in `src/shared/maestro-lib/harness/acp/prompt.ts`
- **What to tell the user when an `acp` turn fails:** `describeAcpFailure()`, `AcpLaunchRecord`, `ACP_NO_COMMAND_MESSAGE` in `src/shared/maestro-lib/harness/acp/failure.ts`
- **Showing what an ACP agent sends (every update, content type and stop reason):** `AcpAgentEventTranslator`, `acpTurnTokens()` in `src/shared/maestro-lib/harness/acp/events.ts`, over `acpContentText()`, `AcpToolCalls`, `describeAcpStop()` beside it
- **What an ACP session told outside its answers (commands, title, context, cost):** `AcpSessionRecord` in `src/shared/maestro-lib/harness/acp/session-record.ts`
- **The model and effort of an `acp` session, and the notice when it does not run with the saved one:** `applyAcpTurnSelection()` in `src/shared/maestro-lib/harness/acp/session-selection.ts`; `observedSessionOf()` in `src/shared/acp/capabilities.ts`
- **The mode of an `acp` tab (picker, CLI):** `readAcpTabMode()`, `changeAcpTabMode()` in `src/main/agents/acp-tab-mode.ts`; `useAcpTabMode()` in `src/renderer/hooks/agent/useAcpTabMode.ts`
- **Which provider's login fits an agent (an `acp` preset of a known provider):** `agentLoginProvider()` in `src/shared/acp/presets.ts`
- **The command of a provider with no program of its own (`acp`):** `resolveAgentOwnCommand()` in `src/shared/maestro-lib/launch/agent-binary.ts`
- **Whether the command an `acp` agent names can be found (this computer or its SSH remote):** `checkAgentCommand()` in `src/main/agents/provider-detection.ts`, `findAgentOwnCommand()` in `src/shared/maestro-lib/launch/agent-binary.ts`, `useAgentCommandCheck()` in `src/renderer/hooks/agent/useAgentCommandCheck.ts`
- **The preset picker and the missing-command notice of an `acp` agent:** `<AcpPresetPicker>`, `<AcpCommandStatus>` in `src/renderer/components/shared/AcpCommandSettings.tsx`
- **The process an `acp` chat tab keeps between turns:** `warmAcpSessionManager` (`closeTab()`, `closeAgent()`, `closeIdleOfAgent()`, `closePool()`) in `src/main/process-manager/spawners/WarmAcpSessionManager.ts`; `acpLaunchChanged()` in `src/shared/acp/capabilities.ts`
- **Starting an `acp` turn outside a chat (grooming, tab names, group chat, consults):** `planAcpBackgroundTurn()`, `acpTurnFields()`, `acpSpawnAudience()` in `src/main/agents/acp-background-turn.ts`
- **Running an `acp` turn from the main process and waiting for its end (Cue):** `runAcpBackgroundTurn()` in `src/main/agents/acp-background-run.ts`
- **Starting and stopping an `acp` agent on an SSH remote:** `planAcpSshLaunch()`, `stopAcpRemote()` in `src/shared/maestro-lib/harness/acp/ssh-launch.ts`
- **An SSH command that leaves stdin and stdout to a protocol:** `buildSshProtocolCommand()` in `src/shared/maestro-lib/launch/ssh-command-builder.ts`, `createRemoteStartFilter()` in `src/shared/maestro-lib/launch/ssh-protocol-start.ts`
- **The conversation an ACP Agent's synopsis reads:** `synopsisConversation()` in `src/renderer/utils/synopsisConversation.ts`
- **The access and the command of a wizard turn (Grok, `acp`):** `wizardTurnAccess()`, `wizardTurnNamesAccess()`, `wizardHasOwnCommand()` in `src/renderer/utils/wizardTurn.ts`
- **The earlier conversations of an ACP agent (list, read, search):** `getSessionStorage(agent)` in `src/main/agents/session-storage.ts`; `listAcpSessions()`, `readAcpConversation()` in `src/shared/maestro-lib/harness/acp/history.ts`; `forgetAcpHistory()` in `src/main/storage/acp-history-cache.ts`
- **Ending an `acp` agent that answered, and stopping it when the app quits:** `endAcpAgent()`, `ACP_EXIT_GRACE_MS` in `src/shared/maestro-lib/harness/acp/end-agent.ts`; `trackAcpAgent()`, `stopLiveAcpAgents()` in `src/main/process-manager/utils/liveAcpAgents.ts`
- **Asking an `acp` agent a question that is not a turn (a short-lived process):** `withAcpAgent()`, `acpAgentLaunch()`, `acpHistoryLaunch()` in `src/main/agents/acp-connection.ts`
- **Testing the connection of an `acp` agent, saved or not (no prompt):** `checkAcpConnection()` in `src/main/agents/acp-connection-check.ts`; `reportAcpCapabilities()`, `ACP_CAPABILITY_LABELS` in `src/shared/acp/connection-check.ts`; `<AcpConnectionTest>` in `src/renderer/components/shared/AcpConnectionTest.tsx`
- **Why an `acp` agent has no session list, and who to name in a history read:** `acpHistoryGap()`, `acpHistoryOwner()`, `opensAgentSessions()` in `src/shared/acp/history.ts`; `useAcpHistoryGap()` in `src/renderer/hooks/agent/useAcpHistoryGap.ts`
- **What one ACP agent can do (negotiated capabilities):** `deriveAcpCapabilities()`, `mergeAgentCapabilities()`, `acpLaunchId()` in `src/shared/acp/capabilities.ts`; `recordAcpCapabilities()`, `getAcpCapabilityRecord()` in `src/main/agents/acp-capabilities.ts`
- **Checking a capability of an agent (pass the agent, not its provider id):** `getAgentCapabilities()`, `hasCapability()` in `src/shared/maestro-lib/providers/capabilities.ts`; `useAgentCapabilities()`, `hasCapabilityCached()` in `src/renderer/hooks/agent/useAgentCapabilities.ts`
- **Which usage figures an ACP agent gave, and the words for one it did not:** `reportedUsage()`, `orNotReported()`, `NOT_REPORTED` in `src/shared/acp/usage-display.ts`; `usageFigureNote()` in `src/renderer/components/UsageDashboard/usageCoverage.ts`; `canEstimateCost()` in `src/shared/modelPricing.ts`
- **Refusing an image for an ACP agent that reads none:** `refuseAcpAgentImage()` in `src/renderer/components/ChatComposer/capabilities.ts`
- **The MCP servers and directories of an ACP session:** `openAcpMcpServers()` in `src/main/agents/acp-mcp-servers.ts`; `assertAcpDirectoryRoots()`, `reachableAcpMcpServers()`, `acpStdioMcpServer()` in `src/shared/maestro-lib/harness/acp/workspace.ts`
- **The launch line of the plugin tool bridge (every transport):** `pluginBridgeServerSpec()` in `src/shared/plugins/mcp-agent-config.ts`; `hostPluginBridge()` in `src/cli/services/plugin-bridge.ts`
- **Whether an agent's provider can start on this machine (CLI):** `localProviderProblem()` in `src/cli/services/local-provider.ts`
- **A synopsis prompt that carries the conversation:** `synopsisPromptWithTranscript()` in `src/shared/synopsis.ts`
- **Running the Cue turn of an `acp` agent without the desktop:** `runCueAcpTurn()` in `src/cli/services/cue-acp-run.ts`
- **A short synchronous key from a text, in any process:** `textFingerprint()` in `src/shared/dataview/textFingerprint.ts`
- **Whether a provider has a CLI turn, or a program of its own:** `cliTransportRefusal()`, `isNativeOnlyProvider()` in `src/shared/maestro-lib/providers/native-control.ts`; `hasOwnBinary()` in `src/shared/maestro-lib/providers/definitions.ts`
- **Whether a provider can be started on this machine:** `canStartProvider()` in `src/shared/maestro-lib/providers/native-control.ts`
- **Sending waiting startup retries once an account signs in:** `retryStartupOutagesNow()` in `src/renderer/stores/retryStore.ts`; `sharesProviderAccount()` in `src/renderer/stores/authOutageStore.ts`
- **Provider translation version compatibility:** `translationVersionLimitation()` in `src/shared/maestro-lib/translation/support.ts`
- **Discovering installed Codex skills:** `discoverCodexSkills()` in `src/main/agents/codex-skills.ts`
- **Reading a Codex account's credentials off disk:** `readCodexAuth()`, `codexAuthHeaders()`, `extractEmailFromJwt()` in `src/main/agents/codex-auth.ts`
- **Parsing a Codex assistant directive:** `parseCodexDirective()`, `findCodexDirectives()`, `KNOWN_CODEX_DIRECTIVES` in `src/shared/codexDirectives.ts`; U+E200 content references via `findCodexContentReferences()`, `KNOWN_CODEX_CONTENT_REFERENCES`
- **Rendering a Codex `visualize` reference inline:** `loadCodexVisualization()`, `parseRenderPySources()`, `exportCodexVisualization()` in `src/main/codex-visualization.ts`, drawn by `CodexVisualizationFrame` in `src/renderer/components/Markdown/components/CodexVisualizationFrame.tsx`
- **Acting on a clicked Codex followup chip:** `requestCodexFollowup()`, `resolveCodexFollowup()`, `codexDirectivesLiveForSource()` in `src/renderer/services/codexFollowup.ts`, drawn by `FollowupChip`
- **Codex Cyber Access Program (Daybreak) and model compatibility:** `codexModelStatus()`, `filterModelsForCyberProgram()`, `describeHiddenCodexModels()`, `describeCodexModelIssue()`, `describeCodexModelReroute()` in `src/shared/codexCyberAccess.ts`, `readCodexAccountAccess()` in `src/main/agents/codex-model-access.ts`
- **The Daybreak switch and per-model Daybreak support (every Codex model picker):** `describeCodexDaybreak()` in `src/shared/codexCyberAccess.ts`, `useCodexDaybreak()` in `src/renderer/hooks/agent/useCodexDaybreak.ts`, `pickTabModel()`, `setTabDaybreak()` in `src/renderer/services/codexDaybreak.ts`
- **OpenCode effort levels (`provider/model#variant` on 2.x, `--variant` on 1.x):** `withEffortSupport()`, `getOpenCodeEffortSupport()` in `src/shared/maestro-lib/launch/opencode-effort.ts`, over `openCodeModelEffortArgs()`, `splitOpenCodeVariant()`, `hasPerModelEffort()` in `src/shared/opencodeModelVariant.ts`
- **Antigravity models and per-model efforts:** `parseAntigravityModelList()`, `resolveAntigravitySelection()`, `resolveAntigravityModelEffortArgs()`, `readAntigravityModelEffortArgs()`, `antigravitySdkSelection()`, `parseAntigravityUnknownModel()` in `src/shared/antigravityModels.ts`

#### Providers, accounts, and auth

- **Native Pianola question cores:** `extractQuestionCores()` in `src/shared/pianola/pianola-awaiting-detector.ts`

- **Claude Code's memory folder for a project:** `resolveClaudeMemoryPath()`, `discoverClaudeMemoryRoot()` in `src/shared/maestro-lib/translation/memory.ts`, `resolveConfigDirKeyFromEnv()` in `src/shared/maestro-lib/launch/interactive-mode.ts`
- **Which Hermes home (profile) an agent runs in:** `resolveHermesHome()`, `scanHermesProfileFlag()` in `src/shared/maestro-lib/providers/hermes-home.ts`
- **Discovering a project's Claude Code skills:** `discoverClaudeSkills()` in `src/shared/maestro-lib/agents/claude-skills.ts`
- **Agent display name:** `getAgentDisplayName()` in `src/shared/agentMetadata.ts`
- **Whether a recorded pid is still that process (PID reuse):** `probeProcess(identity)`, `currentProcessIdentity()` in `src/shared/processIdentity.ts`
- **A small JSON file several processes rewrite (CLI + desktop):** `withFileLockSync(lockPath, fn)`, `atomicWriteFileSync()`, `isTransientFsError()`, `isWindowsBusyRefusal()` in `src/shared/crossProcessLock.ts`
- **Switching the account an agent runs as:** `accountSwitchBlocker()`, `buildSwitchableAccounts()`, `accountSwitchEnv()` in `src/shared/providerAccountSwitch.ts`; `switchAgentAccount()` in `src/renderer/services/agentAccountSwitch.ts`; `carryProviderSession()` in `src/main/agents/provider-account-switch.ts`
- **Two-letter labels for a set of agents:** `buildAgentInitials(agents)`, `agentInitialCandidates(name)` in `src/shared/agentInitials.ts`
- **Installing a missing provider CLI / telling "not installed" from "crashed":** `getAgentInstallInfo()`, `getAgentInstallCommand()`, `classifyMissingBinary()`, `classifyAgentErrorMissingBinary()`, `agentNotInstalledMessage()`, `agentCliLabel()` in `src/shared/agentInstall.ts`
- **Detecting or installing an agent's CLI where the agent runs:** `useRemoteAgentDetection()` in `src/renderer/hooks/agent/useRemoteAgentDetection.ts`; `agentInstallPlatform()` in `src/shared/agentInstall.ts`; `loginTerminalSshConfig(session)` in `src/renderer/components/LoginTerminal.tsx`
- **Which providers a user can pick:** `AGENT_PICKER_META`, `PICKABLE_AGENT_IDS`, `getAgentPickerMeta()`, `AGENT_AUTOSELECT_ORDER` in `src/shared/agentMetadata.ts`
- **"Show only providers this machine can run":** `filterToAvailableProviders()`, `providerLocationLabel()` in `src/renderer/utils/providerAvailability.ts`, rendered by `<ProviderAvailabilityBar>`
- **Whether a provider can read images:** `agentCanReadImages()`, `agentIdCanReadImages()`, `PROVIDER_IMAGE_MEDIA_TYPES`, `isProviderImageMediaType()` in `src/shared/maestro-lib/providers/capabilities.ts`
- **Which provider account an agent runs as:** `resolveAgentProfile()`, `resolveAgentAccountKey()`, `effectiveAgentCustomEnvVars()`, `resolveAgentBillingCredential()`, `isImplicitDefaultProfile()` in `src/shared/providerProfiles.ts`; `useProviderProfiles()` in `src/renderer/hooks/stats/useProviderProfiles.ts`
- **Naming an agent's provider account on a surface about that one agent:** `profileAccountShortLabel()`, `isImplicitDefaultProfile()` in `src/shared/providerProfiles.ts`
- **An agent's model list, and refreshing it:** `discoverAgentModels()` in `src/main/agents/model-discovery.ts`; `refreshModels()` on `useAgentModelEffortOptions()`; `MODELS_REFRESHED_CHANNEL` in `src/shared/agentModelsRefresh.ts`
- **Which provider CLIs are detected, and re-checking:** `detectProviders()`, `refreshProviders()` in `src/main/agents/provider-detection.ts`; rows via `toDetectedProviderRows()` in `src/shared/detectedProviders.ts`
- **Which account dirs exist for a provider (main):** `getProviderAccountDirs(toolType, options?)` in `src/main/agents/provider-account-dirs.ts`
- **Keeping a user's OpenCode deny rules over Maestro's auto-approve:** `withOpenCodeUserDenyRules()` in `src/main/agents/opencode-config.ts`; `composeOpencodeAutoApproveConfig()`, `collectOpencodeDenyRules()`, `OPENCODE_AUTO_APPROVE_CONFIG_CONTENT` in `src/shared/opencodePermissions.ts`
- **OpenCode config paths and JSONC (`opencode.json` / `opencode.jsonc`):** `withOpenCodeJsoncVariants()`, `stripJsonc()` in `src/main/agents/opencode-config.ts`
- **Which account dir an agent runs under:** `resolveAgentAccountDir()`, `resolveAgentEnvValue()` in `src/shared/agentAccountDir.ts` (store-reading wrappers in `src/main/agents/provider-account-dirs.ts`)
- **Naming the account a login acts on:** `<AccountPill>`, `ghAccountLabel()` in `src/renderer/components/ui/AccountPill.tsx`; `parseGhActiveAccount()` in `src/main/utils/ghErrors.ts`
- **Whether a login flow can fix an auth failure:** `classifyCredentialKind()`, `credentialKindBlocksLogin()`, `providerAuthKey()` in `src/shared/providerAuthIdentity.ts`
- **Typing a login command into a shell:** `formatAgentLoginCommand()`, `loginShellSyntaxFor()` in `src/shared/agentMetadata.ts`
- **Which provider generates a synopsis:** `synopsisProviderChoice()`, `pickFirstAvailableProvider()` in `src/shared/directorNotesProvider.ts`; `resolveSynopsisProvider()` in `src/main/utils/director-notes-provider.ts`
- **Changing an agent's provider:** `switchAgentProvider()`, `switchTabProvider()`, `resolveTurnProvider()` in `src/shared/maestro-lib/agents/providerSwap.ts`; `swapProviderOverrides()` in `src/shared/maestro-lib/agents/providerOverrides.ts`
- **A Claude cyber-safeguard refusal and the account's Cyber Verification Program (CVP) status:** `parseClaudeCyberRefusal()`, `describeClaudeCyberRefusal()` in `src/shared/claudeCyberRefusal.ts`, shown through the optional `AgentOutputParser.extractNotice()` hook.
