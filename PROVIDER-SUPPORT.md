# Adding Agent Support

This guide explains how to add support for a new AI coding agent (provider) in Maestro. It covers the architecture, required implementations, and step-by-step instructions.

## Multi-Provider Architecture Status

**Status:** ✅ Foundation Complete (2025-12-16)

The multi-provider refactoring has established the pluggable architecture for supporting multiple AI agents:

| Component           | Status      | Description                                                        |
| ------------------- | ----------- | ------------------------------------------------------------------ |
| Capability System   | ✅ Complete | `AgentCapabilities` interface, capability gating in UI             |
| Generic Identifiers | ✅ Complete | `claudeSessionId` → `agentSessionId` across 47+ files              |
| Session Storage     | ✅ Complete | `AgentSessionStorage` interface, Claude + OpenCode implementations |
| Output Parsers      | ✅ Complete | `AgentOutputParser` interface, Claude + OpenCode parsers           |
| Error Handling      | ✅ Complete | `AgentError` types, detection patterns, recovery UI                |
| IPC API             | ✅ Complete | `window.maestro.agentSessions.*` replaces `claude.*`               |
| UI Capability Gates | ✅ Complete | Features hidden/shown based on agent capabilities                  |

For native steering, approval propagation, and interaction ownership, see [Native Harness Control](docs/agent-guides/NATIVE-HARNESS-CONTROL.md). ACP catalog membership alone is not a support or steering claim.

### Adding a New Agent

To add support for a new agent, follow this checklist. The agent completeness test (`agent-completeness.test.ts`) will fail CI if any required step is missed.

#### Required Steps

1. **Add agent ID** to `src/shared/agentIds.ts` → `AGENT_IDS` tuple
2. **Add agent definition** to `src/main/agents/definitions.ts` → `AGENT_DEFINITIONS` array
3. **Define capabilities** in `src/main/agents/capabilities.ts` → `AGENT_CAPABILITIES` record (24 boolean fields)
4. **Add display name & beta status** to `src/shared/agentMetadata.ts` - add entry to the internal `AGENT_DISPLAY_NAMES` record and optionally to `BETA_AGENTS` set (both are module-private; use `getAgentDisplayName()` and `isBetaAgent()` to read them)
5. **Add context window default** (if applicable) to `src/shared/agentConstants.ts` → `DEFAULT_CONTEXT_WINDOWS`
6. **Register it in the provider pickers** - add an entry to `AGENT_PICKER_META` in `src/shared/agentMetadata.ts` (description + brand color), or `null` if the agent must never be offered. This is what puts the provider in the New Agent modal, the New Agent Wizard's tile strip, and the Group Chat moderator dropdown, all at once. See [Step 2.6](#step-26-register-the-provider-in-the-pickers)
7. **Add a re-auth command** to `AGENT_LOGIN_COMMANDS` in `src/shared/agentMetadata.ts` (`null` only when the agent carries no credentials of its own)
8. **Draw the tile logo** - add a `case` to `AgentLogo` in `src/renderer/components/Wizard/screens/AgentSelectionScreen/components/AgentLogo.tsx`, and a glyph to `AGENT_ICONS` in `src/renderer/constants/agentIcons.ts`
9. **Sync renderer interfaces** - add any new capability flags to `AgentCapabilities` in `src/renderer/hooks/agent/useAgentCapabilities.ts`, `src/renderer/types/index.ts`, and `src/renderer/global.d.ts`

#### Conditional Steps (based on capabilities)

10. **If `supportsJsonOutput: true`**: Create output parser at `src/main/parsers/{agent}-output-parser.ts`, register in `src/main/parsers/index.ts`
11. **If output parser exists**: Add error patterns to `src/main/parsers/error-patterns.ts`
12. **If `supportsSessionStorage: true`**: Create session storage extending `BaseSessionStorage` at `src/main/storage/{agent}-session-storage.ts`, register in `src/main/storage/index.ts`
13. **If `supportsAdditionalDirectories: true`**: Add `additionalDirArgs` to the agent's definition in `src/main/agents/definitions.ts` - see [Step 3.5](#step-35-additional-directories)
14. **If the agent needs binary probing beyond `$PATH`**: Add install locations to `src/main/agents/path-prober.ts` (both the Windows and the POSIX tables)
15. **Declare translation support or explicit limitations**: follow the [Provider Translation Contract](#provider-translation-contract). Native History browsing, native resume, and cross-provider context translation are separate capabilities; do not infer one from another. This contract is an onboarding requirement, not an additional completeness-test check today.
16. **If adding native protocol control**: register the provider in `src/shared/maestro-lib/providers/native-control.ts`, implement the adapter behind `HarnessControlHandle`, route interactions through `InteractionBroker`, and add protocol conformance plus owner/lifecycle coverage. Keep the current transport available per agent until live qualification passes.

#### CI Enforcement

The `agent-completeness.test.ts` test validates:

- Every ID in `AGENT_IDS` has a definition in `AGENT_DEFINITIONS` (and vice versa)
- Every definition has capabilities in `AGENT_CAPABILITIES` with all required fields
- Every agent with `supportsJsonOutput` has a registered output parser
- Every agent with `supportsSessionStorage` has a registered session storage
- Every agent with an output parser has error patterns registered
- Every agent declares `additionalDirArgs` **iff** `supportsAdditionalDirectories` is true
- Every agent declares `tokenSpeedMeasurement`; `'stream'` requires a parser with `extractCallTiming`, `'transcript'` requires a session storage
- Every ID in `AGENT_IDS` has a picker decision in `AGENT_PICKER_META` (compile-time: the record is keyed by `AgentId`)
- Every pickable agent has a real, non-hidden definition and a usable re-auth command
- Every pickable agent draws a real logo rather than the blank fallback ring (`AgentSelectionScreen/components.test.tsx`)

#### Feature Coverage Audit (what CI does not check)

Passing the completeness test means the agent launches. It does not mean the agent takes part in every feature. Many features keep their own per-provider table, switch, or allowlist, and a provider missing from one is silently skipped: no error, just a feature that never fires for it. The 2026-11 Antigravity audit found eleven of these on an integration that passed CI.

Make a decision at every row below: add an entry, gate it on a capability, or write down why the provider is absent on purpose (in the code comment next to the table, the way `PROVIDER_PROFILE_CONFIGS` does). "Not checked" is not one of the options.

| Area                    | Where                                                                                                                                               | What to decide                                                                                                                                                       |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Models and effort       | `discoverModels` / `runConfigOptionDiscovery` in `src/main/agents/detector.ts`; `dynamic: true` config options in the definition                    | Does the CLI list its models and efforts? Read them instead of hard-coding, and keep a static fallback for a signed-out CLI                                          |
| Auto Run tiers          | `TIER_MODELS`, `EFFORT_LADDERS`, `RESUME_SHARES_THREAD` in `src/shared/modelTiers.ts`                                                               | Tier models and effort ladder, and whether a resumed synopsis writes into the tab's own thread (then it must keep the session's model)                               |
| Tier models vs. account | `CATALOG_CHECKED_TIER_PROVIDERS` / `unofferedTierModel` in `src/shared/modelTiers.ts`                                                               | If discovery lists exactly what the account offers, check tier models against it so an unoffered model warns and inherits instead of failing the task                |
| Effort refusals         | `parseEffortRejection` in `src/shared/effortRejection.ts`                                                                                           | The CLI's exact refusal text, and whether refusals are per model                                                                                                     |
| Credentials             | `classifyCredentialKind` in `src/shared/providerAuthIdentity.ts`; `getKnownAuthDirs` in `src/main/ipc/handlers/agents.ts`                           | Every non-login credential (API key, gateway URL, cloud ADC). Unclassified ones default to `oauth`, and Maestro then offers a login that cannot fix them             |
| Accounts                | `PROVIDER_PROFILE_CONFIGS` in `src/shared/providerProfiles.ts`                                                                                      | The env var that relocates the account home, or a dated "absent on purpose" note                                                                                     |
| Env var suggestions     | `PROVIDER_ENV_VAR_SUGGESTIONS` in `src/shared/envVarCatalog.ts`                                                                                     | The vars users reach for: credentials, gateway, account dir, and any var Maestro itself reads for the provider                                                       |
| Install and PATH        | `path-prober.ts` (both tables); the Windows extra-PATH list in `src/shared/pathUtils.ts`; `TOOL_TYPE_ALIASES` in `src/shared/agent-run/provider.ts` | Installer locations on every OS, and the binary name as an alias when it differs from the agent id                                                                   |
| MCP                     | `MCP_CONFIG_BY_AGENT` in `src/shared/plugins/mcp-agent-config.ts`; coworking installers                                                             | The config file shape and whether a flag or env var can overlay it. Ship `verified: false` until a live run proves injection                                         |
| Lifetime stats          | `getGlobalStats` in `src/main/ipc/handlers/agentSessions.ts`                                                                                        | With `supportsUsageStats` and session storage, the provider belongs in the About and Usage Dashboard totals                                                          |
| Pianola memory          | `HISTORY_PROVIDERS` in `src/main/storage/historical-inventory.ts` and `PianolaModal/MemorySetup.tsx`; `memory-providers.ts`                         | If it can run memory extraction, its own history should be a source too                                                                                              |
| Answer assembly         | `streamsTokenDeltaText` in `src/shared/agentConstants.ts`; usage modes in `cue-process-lifecycle.ts` and `turn-capture.ts`                          | Are partial `text` events token deltas (join with nothing) or whole messages (join with `\n`)? Is usage per step, cumulative, or terminal?                           |
| Prompt delivery         | `stdinPromptArgs`, `stdinPromptEncoder`, `supportsPromptViaStdin`; `encodeStdinPrompt` in `src/shared/maestro-lib/launch/prompt-delivery.ts`        | Windows caps the command line near 32K and providers without `--append-system-prompt` embed the system prompt. Find the CLI's stdin route, raw or a message envelope |
| Read-only features      | `SYNOPSIS_PROVIDER_PREFERENCE` (`directorNotesProvider.ts`), `FEEDBACK_PROVIDERS` (`feedbackAccounts.ts`), wizard discovery                         | These need a CLI-enforced read-only turn. Re-check `supportsReadOnlyMode` against the CLI's plan or approval modes, not just `--sandbox`                             |
| Wizards                 | `supportsWizard`; `src/renderer/utils/grokWizard.ts` as the pattern for a provider-specific wizard helper                                           | A live discovery turn that returns the structured reply; desktop `onData` already carries answer text                                                                |
| Context transfer        | `AGENT_ARTIFACTS`, `AGENT_TARGET_NOTES` in `src/renderer/services/contextGroomer.ts`                                                                | Brand, model, path and flag terms to scrub, and what the target cannot do                                                                                            |
| Provider translation    | `src/shared/maestro-lib/translation/support.ts` and the [Provider Translation Contract](#provider-translation-contract)                             | Declared directions, or explicit limitations per resource class                                                                                                      |
| Plugin attachments      | `ORIGINAL_ATTACHMENT_PROVIDERS` in `src/main/plugins/plugin-headless-agent-runner.ts`                                                               | Whether a local turn reads a staged file named by path in the prompt                                                                                                 |
| Steering and control    | `SDK_PROVIDERS`, `NATIVE_STEERING_PROVIDERS` in `src/shared/maestro-lib/providers/native-control.ts`; `sendMenu.ts`, `executionQueue.ts`            | Does the CLI steer a running turn (ACP, app server, SDK)? See [Native Harness Control](docs/agent-guides/NATIVE-HARNESS-CONTROL.md)                                  |
| Slash commands          | Discovery chains in `src/main/ipc/handlers/agents.ts` and `useWizardHandlers.ts`                                                                    | Only when `supportsSlashCommands` is true in the mode Maestro runs                                                                                                   |

**Find the tables you missed.** List every source file that names three or more other provider ids but never yours, then read each one:

```bash
P=antigravity  # your agent id
grep -rlE "['\"](claude-code|codex|opencode|grok|copilot-cli|factory-droid|qwen3-coder)['\"]" src \
  --include='*.ts' --include='*.tsx' | grep -v __tests__ | xargs grep -L "$P"
```

**Re-audit `false` against upstream, live.** A capability set to `false` because something was "not documented" goes stale when the CLI ships it. On every CLI version bump, check each `false` flag against the vendor's current docs, changelog and `--help`, then confirm with a real run before flipping it, and record the version you checked in the flag's comment (`// agy 1.5.16: ...`). The Antigravity audit found `supportsReadOnlyMode`, `supportsPromptViaStdin` and `supportsAdditionalDirectories` all `false` with "undocumented" comments after agy had shipped `--settings` deny rules, `--input-format stream-json` and `--add-dir`. It also found a parser trusting `result.usage` as the turn total, which only holds on a conversation's first turn. Read every usage field on a resumed turn, not just a fresh one.

See detailed instructions below.

## Table of Contents

- [Vernacular](#vernacular)
- [Architecture Overview](#architecture-overview)
- [Agent Capability Model](#agent-capability-model)
- [Step-by-Step: Adding a New Agent](#step-by-step-adding-a-new-agent)
- [Provider Translation Contract](#provider-translation-contract)
- [Implementation Details](#implementation-details)
- [Error Handling](#error-handling)
- [Testing Your Agent](#testing-your-agent)
- [Supported Agents Reference](#supported-agents-reference)

---

## Vernacular

Use these terms consistently throughout the codebase:

| Term                 | Definition                                                                   |
| -------------------- | ---------------------------------------------------------------------------- |
| **Maestro Agent**    | A configured AI assistant in Maestro (e.g., "My Claude Assistant")           |
| **Provider**         | The underlying AI service (Claude Code, OpenCode, Codex, Gemini CLI)         |
| **Provider Session** | A conversation session managed by the provider (e.g., Claude's `session_id`) |
| **Tab**              | A Maestro UI tab that maps 1:1 to a Provider Session                         |

**Hierarchy:** `Maestro Agent → Provider → Provider Sessions → Tabs`

---

## Architecture Overview

Maestro uses a pluggable architecture for AI agents. Each agent integrates through:

1. **Agent Definition** (`src/main/agents/definitions.ts`) - CLI binary, arguments, detection
2. **Capabilities** (`src/main/agents/capabilities.ts`) - Feature flags controlling UI
3. **Output Parser** (`src/main/parsers/`) - Translates agent JSON to Maestro events
4. **Session Storage** (`src/main/storage/`) - Optional browsing of past sessions
5. **Error Patterns** (`src/main/parsers/error-patterns.ts`) - Error detection and recovery

```
┌─────────────────────────────────────────────────────────────┐
│                        Maestro UI                           │
│  (InputArea, MainPanel, AgentSessionsBrowser, etc.)        │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                    Capability Gates                          │
│  useAgentCapabilities() → show/hide UI features             │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                    ProcessManager                            │
│  Spawns agent, routes output through parser                 │
└─────────────────────────────────────────────────────────────┘
                              │
            ┌─────────────────┼─────────────────┐
            ▼                 ▼                 ▼
    ┌──────────────┐  ┌──────────────┐  ┌──────────────┐
    │ ClaudeOutput │  │ OpenCodeOut  │  │ YourAgent    │
    │ Parser       │  │ Parser       │  │ Parser       │
    └──────────────┘  └──────────────┘  └──────────────┘
```

---

## Agent Capability Model

Each agent declares capabilities that determine which UI features are available.

### Capability Interface

```typescript
// src/main/agents/capabilities.ts (24 boolean fields + 1 optional)

interface AgentCapabilities {
	// Core features
	supportsResume: boolean; // Can resume previous conversations
	supportsReadOnlyMode: boolean; // Has a plan/read-only mode
	supportsJsonOutput: boolean; // Emits structured JSON for parsing
	supportsSessionId: boolean; // Emits session ID for tracking

	// Input capabilities
	supportsImageInput: boolean; // Can receive images in prompts
	supportsImageInputOnResume: boolean; // Can receive images when resuming a session
	supportsSlashCommands: boolean; // Has discoverable slash commands
	supportsStreamJsonInput: boolean; // Accepts --input-format stream-json for image stdin
	supportsPromptViaStdin: boolean; // CLI reads the prompt from stdin when it is not an argument

	// Storage & tracking
	supportsSessionStorage: boolean; // Persists provider sessions we can browse
	supportsCostTracking: boolean; // Reports token costs
	supportsUsageStats: boolean; // Reports token counts

	// Execution behavior
	supportsBatchMode: boolean; // Runs per-message (vs persistent process)
	requiresPromptToStart: boolean; // No eager spawn - needs prompt to start
	supportsStreaming: boolean; // Streams output incrementally
	supportsModelSelection: boolean; // Supports --model flag for model selection

	// Display & classification
	supportsResultMessages: boolean; // Distinguishes final result from intermediary
	supportsThinkingDisplay: boolean; // Emits streaming thinking/reasoning content

	// Context transfer
	supportsContextMerge: boolean; // Can receive merged context from other sessions
	supportsContextExport: boolean; // Can export context for transfer to other agents

	// Feature gating (used instead of hardcoded agent ID lists)
	supportsWizard: boolean; // Supports inline wizard structured output
	supportsGroupChatModeration: boolean; // Can serve as group chat moderator
	usesJsonLineOutput: boolean; // Uses JSONL (not JSON) in batch mode
	usesCombinedContextWindow: boolean; // Combined input+output context display

	// Filesystem scope
	supportsAdditionalDirectories: boolean; // CLI can grant dirs outside the cwd (e.g. --add-dir)

	// Token speed (required, non-boolean)
	tokenSpeedMeasurement: 'transcript' | 'stream' | 'none'; // Where per-call tokens/sec comes from

	// Optional non-boolean
	imageResumeMode?: 'prompt-embed'; // How to handle images on resume when -i unavailable
}
```

> **Note:** The interface and `DEFAULT_CAPABILITIES` are defined once, in
> `src/shared/types.ts`; `src/shared/maestro-lib/providers/capabilities.ts`
> holds the per-agent values, and `src/main/agents/capabilities.ts` re-exports it.

### Capability-to-UI Feature Mapping

| Capability                      | UI Feature                                        | Hidden When False                                                          |
| ------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------- |
| `supportsResume`                | Resume button                                     | Button disabled                                                            |
| `supportsReadOnlyMode`          | Read-only toggle                                  | Toggle hidden                                                              |
| `supportsJsonOutput`            | Output parsing                                    | Raw text fallback                                                          |
| `supportsSessionId`             | Session ID pill                                   | Pill hidden                                                                |
| `supportsImageInput`            | Image attachment button                           | Button hidden                                                              |
| `supportsImageInputOnResume`    | Image attach on resume                            | Button hidden on resume                                                    |
| `supportsSlashCommands`         | Slash command autocomplete                        | Autocomplete disabled                                                      |
| `supportsStreamJsonInput`       | Image via stdin (stream-json)                     | Uses file path fallback                                                    |
| `supportsPromptViaStdin`        | Windows sends long prompts over stdin             | Uses provider `promptFileArgs` when available; otherwise argv limits apply |
| `supportsSessionStorage`        | Sessions browser tab                              | Tab hidden                                                                 |
| `supportsCostTracking`          | Cost widget                                       | Widget hidden                                                              |
| `supportsUsageStats`            | Token usage display                               | Display hidden                                                             |
| `supportsBatchMode`             | Batch processing                                  | Persistent process mode                                                    |
| `requiresPromptToStart`         | Eager spawn on create                             | Agent spawns immediately                                                   |
| `supportsStreaming`             | Real-time display                                 | Waits for full response                                                    |
| `supportsModelSelection`        | Model dropdown                                    | Dropdown hidden                                                            |
| `supportsResultMessages`        | Show only final result                            | Shows all messages                                                         |
| `supportsThinkingDisplay`       | Thinking/reasoning panel                          | Panel hidden                                                               |
| `supportsContextMerge`          | Receive merged context                            | Merge option hidden                                                        |
| `supportsAdditionalDirectories` | Additional Directories: native `--add-dir` grants | Section still shown; grants are prompt-only and the copy says so           |
| `supportsContextExport`         | Export context                                    | Export option hidden                                                       |
| `supportsWizard`                | Wizard agent selection                            | Agent excluded                                                             |
| `supportsGroupChatModeration`   | Moderator dropdown                                | Agent excluded                                                             |
| `usesJsonLineOutput`            | CLI batch parsing strategy                        | Uses JSON fallback                                                         |
| `usesCombinedContextWindow`     | Context bar display                               | Separate bars                                                              |
| `tokenSpeedMeasurement`         | Tokens tab: Token Speed (and Overview speed row)  | `'none'`: the provider is absent from speed charts                         |

On Windows, OMP uses its provider-defined `promptFileArgs` to receive the complete
effective UTF-8 prompt as an `@file` attachment instead of exceeding command-line
limits. The attachment must not follow `--`, which disables OMP attachment
expansion. OMP does not advertise bare-stdin prompt support. Temporary prompt and
image files are cleaned up on exit and on failed or superseded launches.

### Context Window Configuration

For agents where context window size varies by model (like OpenCode or Codex), Maestro provides a user-configurable setting:

**Configuration Location:** Settings → Agent Configuration → Context Window Size

**How It Works:**

1. **Parser-reported value:** If the agent reports `contextWindow` in JSON output, that value takes priority
2. **User configuration:** If the parser doesn't report context window, the user-configured value is used
3. **Hidden when zero:** If no value is configured (0), the context usage widget is hidden entirely

**Agent-Specific Behavior:**

| Agent       | Default Context Window | Notes                                                                  |
| ----------- | ---------------------- | ---------------------------------------------------------------------- |
| Claude Code | 200,000                | Always reported in JSON output                                         |
| Codex       | 200,000                | Default for GPT-5.x models; user can override in settings              |
| OpenCode    | 128,000                | Default for common models (GPT-4, etc.); user can override in settings |

**Adding Context Window Config to an Agent:**

```typescript
// In agents/definitions.ts, add to configOptions:
configOptions: [
  {
    key: 'contextWindow',
    type: 'number',
    label: 'Context Window Size',
    description: 'Maximum context window size in tokens. Required for context usage display.',
    default: 128000,  // Set a sane default for the agent's typical model
  },
],
```

The value is passed to `ProcessManager.spawn()` and used when emitting usage stats if the parser doesn't provide a context window value.

### Starting Point: All False

When adding a new agent, start with all capabilities set to `false`:

```typescript
'your-agent': {
  supportsResume: false,
  supportsReadOnlyMode: false,
  supportsJsonOutput: false,
  supportsSessionId: false,
  supportsImageInput: false,
  supportsImageInputOnResume: false,
  supportsSlashCommands: false,
  supportsStreamJsonInput: false,
  supportsPromptViaStdin: false,
  supportsSessionStorage: false,
  supportsCostTracking: false,
  supportsUsageStats: false,
  supportsBatchMode: false,
  requiresPromptToStart: false,
  supportsStreaming: false,
  supportsModelSelection: false,
  supportsResultMessages: false,
  supportsThinkingDisplay: false,
  supportsContextMerge: false,
  supportsContextExport: false,
  supportsWizard: false,
  supportsGroupChatModeration: false,
  usesJsonLineOutput: false,
  usesCombinedContextWindow: false,
},
```

Then enable capabilities as you implement and verify each feature.

---

## Step-by-Step: Adding a New Agent

### Step 1: Agent Discovery

Before writing code, investigate your agent's CLI:

```bash
# Check for JSON output mode
your-agent --help | grep -i json
your-agent --help | grep -i format

# Check for session resume
your-agent --help | grep -i session
your-agent --help | grep -i resume
your-agent --help | grep -i continue

# Check for read-only/plan mode
your-agent --help | grep -i plan
your-agent --help | grep -i readonly
your-agent --help | grep -i permission

# Check for directory grants outside the cwd (Additional Directories)
your-agent --help | grep -iE "add-dir|directories|workspace|writable|allowed"

# Test JSON output
your-agent run --format json "say hello" 2>&1 | head -20
```

Document:

- [ ] How to get JSON output
- [ ] Session ID field name and format
- [ ] How to resume a session
- [ ] How to enable read-only mode
- [ ] Token/usage reporting format
- [ ] Whether directories outside the cwd can be granted, and **what a grant means**
      (read? write? both?) - see [Additional Directories](#additional-directories) below

### Step 2: Add Agent Definition

Edit `src/main/agents/definitions.ts`:

```typescript
const AGENT_DEFINITIONS: AgentConfig[] = [
	// ... existing agents
	{
		id: 'your-agent',
		name: 'Your Agent',
		binaryName: 'your-agent',
		command: 'your-agent',
		args: [],

		// CLI argument builders
		batchModePrefix: ['run'], // Subcommand for batch mode
		jsonOutputArgs: ['--format', 'json'], // JSON output flag
		resumeArgs: (sessionId) => ['--session', sessionId],
		readOnlyArgs: ['--mode', 'readonly'],

		// Runtime (set by detection)
		available: false,
		path: undefined,
	},
];
```

### Step 2.5: Add Display Name & Beta Status

Edit `src/shared/agentMetadata.ts`:

```typescript
// Add to the internal AGENT_DISPLAY_NAMES record (not exported - use getAgentDisplayName() to read)
const AGENT_DISPLAY_NAMES: Record<AgentId, string> = {
	// ... existing agents
	'your-agent': 'Your Agent',
};

// If beta, add to the internal BETA_AGENTS set (not exported - use isBetaAgent() to read)
const BETA_AGENTS: ReadonlySet<AgentId> = new Set([
	'codex',
	'opencode',
	'factory-droid',
	'your-agent', // Add here if beta
]);
```

### Step 2.6: Register the Provider in the Pickers

A provider that is defined, capable, and detected is still invisible until it is
registered for the pickers. Maestro asks the user to choose a provider in three
places - the New Agent modal, the New Agent Wizard's tile strip, and the Group
Chat moderator dropdown - and all three read one registry.

Edit `src/shared/agentMetadata.ts`:

```typescript
export const AGENT_PICKER_META: Record<AgentId, AgentPickerMeta | null> = {
	// ... existing agents. Key order does not matter: PICKABLE_AGENT_IDS sorts
	// by display name, so the pickers render one alphabetical list either way.
	'your-agent': {
		description: "Your Vendor's AI coding assistant",
		brandColor: '#4285F4',
	},
	// null withholds an agent from every picker (internal or unshipped)
	terminal: null,
};
```

Three things follow from that one entry:

- `AGENT_TILES` (the wizard strip) is derived from it, so the tile appears with
  the right name, pitch, brand color, and Beta badge.
- `SUPPORTED_AGENTS` (the New Agent modal) re-exports the same list, so the row
  becomes selectable rather than dimmed as "coming soon".
- The Group Chat moderator dropdown filters the same tiles by what is installed,
  so an installed provider becomes a choosable moderator.

The record is keyed by `AgentId`, so adding an id to `AGENT_IDS` does not compile
until a decision is made here. That is deliberate: Grok and Qwen3 Coder each
shipped selectable in the New Agent modal yet absent from the wizard and
un-pickable as a moderator, because the three lists were hand-written and nothing
forced them to agree.

Where the provider LANDS in each list is not your call: `PICKABLE_AGENT_IDS`
sorts by display name so the user scans one predictable alphabetical order
everywhere. If the new provider should also be a candidate DEFAULT - the choice a
picker makes when the user has not made one - add it to `AGENT_AUTOSELECT_ORDER`
in the same file, which is consulted in preference order and skips anything the
user has not installed. Leaving it out is the normal case; it simply means the
provider is never auto-selected.

Then draw the mark. Add a `case` for the agent to `AgentLogo`
(`src/renderer/components/Wizard/screens/AgentSelectionScreen/components/AgentLogo.tsx`)
and a glyph to `AGENT_ICONS` (`src/renderer/constants/agentIcons.ts`). Without
the first, the tile renders the fallback empty ring, which reads as a bug; a test
in `AgentSelectionScreen/components.test.tsx` fails when a pickable provider has
no mark of its own.

Brand colors are run through `readableTextOn()` before painting, so a near-black
or near-background brand color is nudged into legibility rather than vanishing.
Use the real brand color and let the helper do the rest.

### Step 3: Define Capabilities

Edit `src/main/agents/capabilities.ts`:

```typescript
const AGENT_CAPABILITIES: Record<string, AgentCapabilities> = {
	// ... existing agents
	'your-agent': {
		supportsResume: true, // If --session works
		supportsReadOnlyMode: true, // If readonly mode exists
		supportsJsonOutput: true, // If JSON output works
		supportsSessionId: true, // If session ID in output
		supportsImageInput: false, // Start false, enable if supported
		supportsImageInputOnResume: false, // true if images work on resume
		supportsSlashCommands: false,
		supportsStreamJsonInput: false, // true if --input-format stream-json
		supportsPromptViaStdin: false, // true ONLY if the CLI reads the prompt from stdin - verify it; a CLI that needs a flag or a line format there declares stdinPromptArgs / stdinPromptMessage
		supportsSessionStorage: false, // Enable if you implement storage
		supportsCostTracking: false, // Enable if API-based with costs
		supportsUsageStats: true, // If token counts in output
		supportsBatchMode: true,
		requiresPromptToStart: true, // true if no eager spawn
		supportsStreaming: true,
		supportsModelSelection: false, // true if --model flag exists
		supportsResultMessages: false, // Enable if result vs intermediary distinction
		supportsThinkingDisplay: false, // true if thinking/reasoning output
		supportsContextMerge: false, // true if can receive merged context
		supportsContextExport: false, // true if context is exportable
		supportsWizard: false, // Enable if structured wizard output works
		supportsGroupChatModeration: false, // Enable if agent can moderate group chats
		usesJsonLineOutput: false, // true if batch output is JSONL (not JSON)
		usesCombinedContextWindow: false, // true if context = input + output combined
		supportsAdditionalDirectories: false, // true if the CLI can grant dirs outside the cwd
		tokenSpeedMeasurement: 'none', // 'stream' once the parser implements extractCallTiming
	},
};
```

### Step 3.5: Additional Directories

Maestro lets the user grant an agent extra directories beyond its working directory,
each with independent **read** and **write** toggles (`AdditionalDirectory` in
`src/shared/types.ts`). Every agent gets these grants in its system prompt via the
`{{ADDITIONAL_DIRECTORIES}}` block, whether or not its CLI knows anything about
directories - that path needs no per-agent work.

What differs per provider is whether the grants are also **enforced by the CLI**.
Wiring that up is two lines, and the two must agree:

1. `supportsAdditionalDirectories: true` in `capabilities.ts`
2. `additionalDirArgs` in `definitions.ts` - maps the grants to your CLI's flags

```typescript
// src/main/agents/definitions.ts
import { dirsWithAnyAccess, dirsWithWriteAccess, repeatDirFlag } from '../../shared/additionalDirectories';

// A CLI whose flag means "allow tool access to this dir" (Claude Code, Copilot-CLI):
additionalDirArgs: (dirs) => repeatDirFlag('--add-dir', dirsWithAnyAccess(dirs)),

// A CLI whose flag adds a WRITABLE sandbox root (Codex):
additionalDirArgs: (dirs) => repeatDirFlag('--add-dir', dirsWithWriteAccess(dirs)),
```

`agent-completeness.test.ts` fails CI if the capability and the builder disagree in
either direction, so a provider cannot silently promise enforcement it never delivers.

**Read the provider's flag description before picking a helper.** The flags look
identical and are not: Claude Code's `--add-dir` grants tool _access_ (read and
write), while Codex's `--add-dir` only adds a _writable_ root. Handing Codex a
read-only grant would give the sandbox write access the user never asked for.

**Nothing today expresses "write but never read."** A native grant opens the
directory; the finer read/write rule is carried only by the prompt block. Do not
write UI copy or docs that claim otherwise.

Current support:

| Agent           | Flag                              | Grant means               |
| --------------- | --------------------------------- | ------------------------- |
| `claude-code`   | `--add-dir <dir>` (repeatable)    | Tool access (read+write)  |
| `codex`         | `--add-dir <dir>` (repeatable)    | Writable sandbox root     |
| `copilot-cli`   | `--add-dir <dir>` (repeatable)    | Allowed list (read+write) |
| `opencode`      | none (`--dir` only moves the cwd) | Prompt-only               |
| `kilo`          | none (`--dir` only moves the cwd) | Prompt-only               |
| `factory-droid` | unverified                        | Prompt-only               |
| `gemini-cli`    | unverified                        | Prompt-only               |

Emit the flag **once per directory** (`repeatDirFlag`) rather than as a single
variadic list. A variadic option swallows the positional that follows it, and the
prompt is passed positionally on several spawn paths.

### Step 3.6: Token Speed

The Usage Dashboard shows input and output tokens per second **per model API
call**. Every agent declares where that comes from in `tokenSpeedMeasurement`;
the type makes the field required, so a new harness cannot skip the decision.

| Value          | Meaning                                                                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `'transcript'` | The on-disk transcript times each call (session storage puts hourly buckets on `AgentSessionInfo.speed`). On an SSH host, where the transcript is out of reach, the live stream is used instead. |
| `'stream'`     | The live JSON stream marks each call. The parser implements `extractCallTiming(raw)`; the main process times calls as events arrive and stores them in `token_speed_hourly` (stats v16).         |
| `'none'`       | The provider reports no per-call usage. Say why in the comment next to the value.                                                                                                                |

**Implementing `extractCallTiming`.** Return one `CallTimingSignal` per raw
event that marks a call boundary, and `null` for every other event:

- `{ kind: 'start' }` when a request goes out: a turn starts, a tool result is
  handed back, the session initializes. The call is timed from the LATEST start,
  so the window includes the wait for the first token (the same rule the
  transcript path uses).
- `{ kind: 'end', inputTokens, outputTokens, model?, key? }` when a call
  finishes, with THAT call's usage - never a running session total. Input counts
  every prompt token the call processed (fresh, cache writes, cache reads);
  output includes reasoning. Pass a `key` (the message id) when the provider
  repeats one call's message, so the repeats fold into one call.
- `{ kind: 'discard' }` when the call in flight cannot be timed honestly, for
  example a step that ran a tool before reporting its tokens. Reporting it would
  put tool time into the model's speed.

Skip subagent events: their calls run alongside the parent's and would
interleave the clock. Never measure a turn as one call: a turn includes tool
runs, so its rate measures how busy the agent was, not how fast the model was.

`StreamCallTimer` (`src/shared/tokenSpeed.ts`) turns the signals into timed
calls and drops calls shorter than 1 second or longer than 15 minutes.
`call-timing.test.ts` shows the expected marks for every provider that has them.

Current support:

| Agent           | Measurement  | Source                                                                                 |
| --------------- | ------------ | -------------------------------------------------------------------------------------- |
| `claude-code`   | `transcript` | Transcript lines; stream (`assistant` `message.usage`) when on an SSH host             |
| `codex`         | `transcript` | Rollout `token_count`; the stream reports it only after tools run, so no stream timing |
| `opencode`      | `stream`     | `step_start` to `step_finish` tokens; steps that ran a tool are discarded              |
| `pi`, `omp`     | `stream`     | `turn_start` / `tool_execution_end` to the assistant `message_end` usage               |
| `qwen3-coder`   | `stream`     | Claude-format stream-json (`assistant` `message.usage`)                                |
| `copilot-cli`   | `stream`     | `assistant.turn_start` to `assistant.message` `outputTokens`. Output speed only        |
| `antigravity`   | `none`       | `step_update` usage not yet verified as per-step against a live run                    |
| `factory-droid` | `none`       | Usage only once per turn, and the turn includes tool time                              |
| `grok`          | `none`       | No usage in the stream                                                                 |
| `hermes`        | `none`       | Plain-text output, no usage                                                            |

Stream timing starts the day a provider gains it and covers runs that go through
the desktop app's process manager (interactive turns, Auto Run, Cue, group chat).
Agents that `maestro-cli` spawns in its own process are not timed from the stream.

### Step 4: Create Output Parser

<!-- doc-refs-ignore -->

Create `src/main/parsers/your-agent-output-parser.ts`:

```typescript
import { AgentOutputParser, ParsedEvent } from './agent-output-parser';

export class YourAgentOutputParser implements AgentOutputParser {
	parseJsonLine(line: string): ParsedEvent | null {
		try {
			const event = JSON.parse(line);

			// Map your agent's event types to Maestro's ParsedEvent
			switch (event.type) {
				case 'your_text_event':
					return {
						type: 'text',
						sessionId: event.sessionId,
						text: event.content,
						raw: event,
					};

				case 'your_tool_event':
					return {
						type: 'tool_use',
						sessionId: event.sessionId,
						toolName: event.tool,
						toolState: event.state,
						raw: event,
					};

				// IMPORTANT: tag reasoning deltas with isReasoning: true so the
				// renderer routes them to source: 'thinking' logs and the
				// ThinkingMode lifecycle (inline + on-exit clearing) applies.
				// See docs/agent-guides/AGENT-INFRA.md → "Thinking / Tool Log Contract".
				case 'your_reasoning_event':
					return {
						type: 'text',
						sessionId: event.sessionId,
						text: event.content,
						isPartial: true,
						isReasoning: true,
						raw: event,
					};

				case 'your_finish_event':
					return {
						type: 'result',
						sessionId: event.sessionId,
						text: event.finalText,
						usage: {
							input: event.tokens?.input ?? 0,
							output: event.tokens?.output ?? 0,
						},
						raw: event,
					};

				default:
					return null;
			}
		} catch {
			return null;
		}
	}

	isResultMessage(event: ParsedEvent): boolean {
		return event.type === 'result';
	}

	extractSessionId(event: ParsedEvent): string | null {
		return event.sessionId ?? null;
	}
}
```

### Step 5: Register Parser in Factory

Edit `src/main/parsers/agent-output-parser.ts`:

```typescript
import { YourAgentOutputParser } from './your-agent-output-parser';

export function getOutputParser(agentId: string): AgentOutputParser {
	switch (agentId) {
		case 'claude-code':
			return new ClaudeOutputParser();
		case 'opencode':
			return new OpenCodeOutputParser();
		case 'your-agent':
			return new YourAgentOutputParser();
		default:
			return new GenericOutputParser();
	}
}
```

### Step 6: Add Error Patterns (Optional but Recommended)

Edit `src/main/parsers/error-patterns.ts`:

```typescript
export const YOUR_AGENT_ERROR_PATTERNS = {
	auth_expired: [/authentication failed/i, /invalid.*key/i, /please login/i],
	token_exhaustion: [/context.*exceeded/i, /too many tokens/i],
	rate_limited: [/rate limit/i, /too many requests/i],
};
```

### Step 7: Implement Session Storage (Optional)

<!-- doc-refs-ignore -->

If your agent stores sessions in browseable files, create `src/main/storage/your-agent-session-storage.ts`:

```typescript
import { AgentSessionStorage, AgentSession } from '../agent-session-storage';

export class YourAgentSessionStorage implements AgentSessionStorage {
	async listSessions(projectPath: string): Promise<AgentSession[]> {
		// Find and parse session files
		const sessionDir = this.getSessionDir(projectPath);
		// ... implementation
	}

	async readSession(projectPath: string, sessionId: string): Promise<SessionMessage[]> {
		// Read and parse session file
		// ... implementation
	}

	// ... other methods
}
```

### Provider Translation Contract

Every provider integration must document whether sessions, memories, instructions, skills, and custom subagents can be translated in each direction, including unsupported cases. Claude Code and Codex use the shared implementation in `src/shared/maestro-lib/translation/`; [the implementation and evidence ledger](Plans/provider-translation-layer.md) and [native mapping](Plans/provider-translation-native-formats.md) describe its limits. Until an adapter has native resume evidence, keep its direction unverified and retain the switching warning.

Implement translation in `src/shared/maestro-lib/`, with thin desktop and CLI callers using the same migration operation. Search existing storage parsers, memory operations, RPC clients, path/account resolvers, atomic writers, and launch helpers before adding code. Extract environment-neutral pieces with compatibility wrappers; do not make the library import Electron, renderer, or main modules.

#### Implemented entry points and registration

| Surface                     | Entry point                                                                                                                      | Responsibility                                                                                                                 |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Node library                | `translation/index.ts`: `planTranslation`, `applyTranslation`, `recoverTranslation`, `planTabTranslation`, `applyTabTranslation` | Agent-wide or single-tab scope over the same planner, archive, journal, readback and recovery                                  |
| Provider adapters           | `translation/adapters.ts`: `createTranslationRegistry`                                                                           | Register `TranslationAdapter` and explicit `TranslationDirection` pairs                                                        |
| Shared native coordinator   | `translation/service.ts`: `NativeTranslationService`                                                                             | Resolve native ownership, scope, private storage, checkpoints and atomic mapping commits through host dependencies             |
| Desktop host                | `src/main/provider-translation-service.ts`: `ProviderTranslationService.run`                                                     | Resolve effective accounts, native ownership, live processes, scope, private storage, atomic agent mapping commit              |
| IPC/preload                 | `agents:translateProvider` / `window.maestro.agents.translateProvider`                                                           | Typed `TranslationRequest` and `TranslationReport`; optional `tabId`; actions `plan`, `apply`, `status`, `recover`, `rollback` |
| Renderer and remote callers | `src/renderer/services/providerTranslation.ts`                                                                                   | Preserve local drafts/tabs and defer accepted operations until source turns settle                                             |
| Send gate                   | `translation/send.ts`: `prepareTabForSend`, `pendingTranslationSource`, `TranslationSendWaitError`                               | Translate pending context before consuming the message or building resume arguments                                            |
| Headless runtime            | `runtime/translation.ts`: `createRuntimeTranslationService`; `runtime/turns.ts`: `createRuntimeTurns`                            | Supply repository/process dependencies to the shared coordinator and use the same send gate                                    |
| CLI                         | `update-agent --provider <id>`                                                                                                   | Same remote service; `--dry-run`, `--migration <action>`, `--json`, repeatable `--translation-resource <path>`                 |

`--accept-translation-limitations` accepts the displayed warnings; `--force` is a compatibility alias. Neither bypasses blocking conflicts. Refused, failed, and deferred applies do not report a completed switch. Provider migration is separate from changing the working directory, provider binary, account, or environment.

Limitations have three severity tiers. `info` entries need no acceptance and appear in Edit Agent's collapsed Notes list or the CLI's `Notes:` section. `warning` entries require acceptance; `block` entries prevent translation and cannot be accepted. Reuse `limitationsNeedingAcceptance()` from `translation/index.ts` for acceptance gates; plan status is blocked by `block` entries only. Recurring `opaque-runtime-state`, `native-attachment-state`, `historical-instructions` and `native-cwd-drift` entries are info. Possible data or behavior loss, including `interrupted-tool-call-dropped`, remains a warning; unverified native resume still requires review.

CLI migration uses the dedicated WebSocket request/result `provider_translation` / `provider_translation_result`, forwarded to the existing migration callback. Older desktops reject that verb; there is no fallback to a legacy destructive `toolType` settings patch. `--migration-plan <id>` carries a reviewed operation ID through apply, status, recovery or rollback, preserving preflight fingerprint checks. Cue invokes the command through an existing shell Command node, with JSON output and nonzero refusal/failure status; see [Starting Translation from Cue](docs/provider-notes.md#starting-translation-from-cue). This switches the active provider and does not claim independent two-agent or non-switching replica synchronization.

The registered directions join Claude Code, Codex, Grok and OpenCode in every pair, and Antigravity as a source only, all **unverified**. Version support comes from `TRANSLATION_PROVIDER_VERSIONS` in `translation/support.ts`:

| Provider    | Minimum version (`minVersion`) | Tested versions (`testedVersions`)         |
| ----------- | ------------------------------ | ------------------------------------------ |
| Claude Code | `2.1.296`                      | `2.1.296`, `2.1.302`, `2.1.351`, `2.1.358` |
| Codex       | `0.162.1`                      | `0.162.1`, `0.163.0`, `0.178.0`, `0.180.0` |
| Grok        | `1.0.70`, exact versions only  | `1.0.70`                                   |
| OpenCode    | `2.5.1`                        | `2.5.1`                                    |
| Antigravity | `1.6.0`, source only           | `1.6.5`                                    |

Unparseable versions and versions below the minimum block with `unknown-version`; providers without an adapter also block. Valid semver versions at or above the minimum are eligible for preflight. Any version absent from `testedVersions` adds an `untested-version` warning naming the installed and tested versions, and keeps the plan unverified even if the direction is certified for its tested versions. Native record/schema checks still block malformed or unsupported content. A provider with `exactVersionsOnly` (Grok, whose schema is pinned to one source revision) blocks every version outside `testedVersions` instead of warning.

Neither `supportsResume` nor `supportsSessionStorage` certifies translation. Tested versions identify schema coverage, not native certification. Registry certification requires native-resume, repeated-round-trip, resource-discovery evidence and covered payload classes; selected unsupported classes keep warnings even for a certified pair. Isolated live QA on 2.1.302/0.163.0 and on 2.1.358/0.180.0 verified conversation recall in both providers and access to carried project knowledge; execution continuity and repeated incremental synchronization remain uncertified. See the [evidence ledger](Plans/provider-translation-layer.md).

The renderer-safe declarations in `src/shared/maestro-lib/translation/support.ts` are shared by native registration and the Edit Agent provider picker. Destinations with a declared direction from the agent's current provider show `→ Memory + history (preview)` while unverified. This is an adapter discovery hint; preflight still checks the installed versions and actual contents before allowing a switch. Adding a provider requires updating these declarations and registering its native adapter, rather than maintaining a separate UI support list.

To switch, select the destination in Edit Agent, review the automatically read conversion plan and any limitations, then click Save Changes. Saving runs the same migration operation as the CLI. Reading and translation use the shared Spinner with status text; an active source turn shows a waiting status. There is no percentage bar because the migration API does not expose measured completion units. Project memory is carried automatically; additional user-level resources must be selected explicitly.

Minimal adapter registration, using the actual contract (replace `grok` and its schema reader/writer with the provider being integrated):

```typescript
import {
	TRANSLATION_PROVIDER_VERSIONS,
	TranslationRegistry,
	type TranslationAdapter,
} from './src/shared/maestro-lib/translation';

// These provider-specific functions must implement the declared native mapping.
declare const readGrokNative: TranslationAdapter['extract'];
declare const stageGrokNative: TranslationAdapter['stage'];
const grok: TranslationAdapter = {
	provider: 'grok',
	minVersion: '1.0.0', // Replace with the provider's minimum mapped semver version.
	testedVersions: ['1.0.0'], // Replace with versions exercised by schema tests.
	extract: readGrokNative,
	stage: stageGrokNative,
};
const registry = new TranslationRegistry();
registry.register(grok);
registry.declareDirection({
	source: 'claude-code',
	destination: 'grok',
	sourceMinVersion: TRANSLATION_PROVIDER_VERSIONS['claude-code'].minVersion,
	destinationMinVersion: grok.minVersion,
	sourceTestedVersions: TRANSLATION_PROVIDER_VERSIONS['claude-code'].testedVersions,
	destinationTestedVersions: grok.testedVersions,
	verification: 'unverified',
});
// Register the source adapter too before calling planTranslation.
```

`extract` accepts a host-resolved `TranslationIdentity`, tab ID, native session ID and original bytes. It returns ordered `PortableRecord`s, byte/hash artifacts and exact limitations. `stage` receives the destination identity, operation ID, shared RPC connection and `recordIntent`; journal ownership before every native mutation, return fresh native IDs, ownership/readback hashes and original-record lineage. Reuse `assertTranslationTarget` before native writes or history injection to refuse parent symlink escapes from the selected account. Add the adapter and both independently supported directions to `createTranslationRegistry`. The library must not import Electron, main, or renderer code.

#### SSH translation boundaries and prerequisites

The desktop host resolves SSH translation with `resolveSshTranslationHost()` in `src/main/provider-translation-ssh.ts` before any native access. It supplies `createSshTranslationFs()` from `src/main/provider-translation-fs.ts` to the same library transaction used locally. An unresolved or disabled SSH target fails with `sshUnresolvedRemoteMessage()`; no local provider, home or filesystem fallback is allowed. Source and destination run on the agent's configured host.

| Location              | Work and storage                                                                                                                                                                                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote provider host  | Provider version probes, account and project identity, Git common-directory and Claude memory discovery, native transcript/resource reads and writes, destination readback, and owned rollback writes                                                                       |
| Remote knowledge root | `<remote HOME>/.maestro/provider-knowledge/<agent-hash>/<operation-id>/`, including the discovery index and selected resource bodies; opt-in native resources and Git exclusions also go to the remote repository                                                           |
| Local Maestro host    | Planning/reconciliation, private raw archives, checkpoints, journals and process locks under `provider-translations`, plus the agent's native-session mappings. Status can read the local journal while SSH is unavailable; native recovery/rollback needs that same remote |

`TranslationFs` in `translation/fs-port.ts` is the native filesystem port; `localTranslationFs` preserves local behavior, and `TranslationArchive.archiveFs` always stays local. Pass `nativeFs` through extraction, guards, staging, readback and rollback. Remote paths use POSIX rules even when Maestro runs on Windows. Reuse the [canonical filesystem and SSH utilities](docs/agent-guides/CANONICAL-UTILITIES.md#providers-accounts-and-auth); do not add another transport.

| Remote requirement                                                      | Purpose and failure behavior                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Working Claude Code/Codex binaries at supported versions                | Probes honor the provider binary name, custom path, arguments and effective remote environment. Missing binaries or failed `--version` probes refuse planning; the version policy above still applies                                                            |
| POSIX `sh`, `base64` with `-d`, and `realpath` or working `readlink -f` | Preserve native bytes and resolve physical paths. Preflight names missing `base64` or path-resolution support rather than blocking every SSH agent                                                                                                               |
| GNU/BSD filesystem tools                                                | The transport uses `stat`, `find` with depth controls and NUL-delimited output, `readlink`, `ln`, `mkdir`, `mktemp`, `wc`, `chmod`, `mv`, `rm` and `sync` for durable writes. These operations propagate errors; the identity probe does not check every utility |
| Git and a remote Codex import channel                                   | Git resolves project/worktree ownership and optional exclusions. Codex destinations require `codex app-server` over SSH stdio with `thread/start`, `thread/inject_items` and `thread/items/list`; normal SSH turns remain on `codex exec`                        |

Account selection uses remote `HOME`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME`, including the shared account-key rules. The import pins the destination `CODEX_HOME` and reuses `openCodexTranslationConnection()` with `wrapSpawnWithSsh()` and the existing JSON-RPC client. It reads the durable rollout through the SSH filesystem port. A disconnect leaves the local journal for inspection/recovery; it does not authorize replay or deletion of an unowned remote file. Managed knowledge bindings check the saved SSH config fingerprint, remote home and symlink boundaries; a local or different-host launch cannot use them.

**Live-check result, 2026-10-17: SSH live check skipped.** The explicit `skip: true` input and result are recorded in [[Plans/provider-translation-layer]] under Hardening log. Claude Code to Codex and Codex to Claude Code remain unverified over SSH. Fake-remote and RPC regression cases were added and statically checked, but not executed under the conductor's no-tests instruction. Native recall, round-trip continuity and live write boundaries have no acceptance evidence; native SSH certification remains deferred.

#### Tab scope and translate-at-send

An agent-wide switch through Edit Agent or `maestro-cli update-agent --provider` translates only open `aiTabs`. `translationSessionTabs()` still gathers all identities for ownership and parking. Closed, unified-closed, snoozed/grouped, orphaned and History-only identities enter `TranslationPlan.deferredTabs` without native extraction or injection. Edit Agent and CLI `--dry-run` list **Translated now** and **Translated on next use**, with counts. A malformed closed transcript is checked when that tab is used, so it does not block the initial switch.

Commit parks deferred source IDs in `providerSessions` and records `pendingTranslation` when the source has native context. Reopening, waking or resuming from History restores ownership without translation; the next send imports the pending context. The marker takes precedence over an older destination session so a return switch cannot silently resume stale context.

For one tab, use `planTabTranslation()` / `applyTabTranslation()` with `TranslationPlan.tabId`, and pass that ID to `commitTranslationSession()`. The existing `TranslationRequest.tabId` carries this scope through IPC, preload, web and renderer clients, including saved deferrals. Only the selected native conversation and mapping change; other tabs, agent defaults and queued settings remain intact. If the destination is not active, its new native ID stays parked. Checkpoints and resource reconciliation remain agent-wide: merge the selected conversation, retain all lineage, reject stale checkpoint plans and reuse unchanged managed knowledge and native projections. Recovery and rollback use the same scoped journal and preserve reused knowledge.

Both desktop send paths use `prepareProviderTranslationForSend()` around `prepareTabForSend()`; headless `createRuntimeTurns()` calls the library gate directly. `NativeTranslationService` owns the shared native work, with desktop dependencies in `ProviderTranslationService` and runtime dependencies in `createRuntimeTranslationService()`. Run the gate before consuming a message or assembling its resume arguments, then reload the committed native session ID. Remote pending sends enter the same desktop queue path.

Queuing counts as sending: preserve the captured provider/model/effort throughout translation. A send never needs consent: warnings are recorded on the operation. A block, an ambiguous source, a thrown preflight or a failed translation is recovered or rolled back, then `continueTabWithoutConversion()` puts the conversation ahead of the message as plain text, with one quiet transcript line. It never starts fresh by itself. A live source defers without interruption, and the message sends when it settles. Desktop progress reads **Translating context from &lt;provider&gt;**. An unreadable transcript, or a committed conversion that can be neither finished nor undone, fails the send with that reason and keeps the message.

#### Native history and identity

- Declare supported provider versions, native formats, account roots, project/worktree identity, and import/export mechanisms. Prefer provider-supported imports to internal database writes.
- Preserve ordered messages and roles, content blocks, attachments, tool call/result linkage, branches, timestamps, compaction boundaries, and source provenance. Flattened History display messages are not a lossless transport.
- After compaction, the destination receives the source provider's own latest summary plus later records. Maestro never writes a summary itself. Claude starts at the first `isCompactSummary: true` user row after the last `compact_boundary`; Codex uses the last `compacted.payload.replacement_history` when non-empty, otherwise its legacy `message` summary, followed by later Responses items. Earlier portable records remain archive-only and original bytes stay archived. Reuse `activeContextRecords()` for projection, capacity and per-tab active/archive counts; unmarked legacy records remain active. `compaction-window` is info, while real branches and sidechains retain `native-boundary` warnings. Missing latest summary/history blocks. Full checkpoint origins remain known on return hops, preventing duplicate imports or lost archive evidence. See [[Plans/provider-translation-native-formats]].
- Resolve the session origin from the first Claude row carrying `cwd` or Codex `session_meta.payload.cwd`. Use the canonical `isPathAtOrUnderRoot()` on paths resolved through the selected native filesystem: an origin equal to or inside `identity.projectRoot` is allowed; an outside origin blocks with `native-project-root-mismatch`. Later cwd changes, including Codex turn context and moves outside the project, add one `native-cwd-drift` info entry per conversation and retain the original directory evidence.
- Within the active window, block missing or duplicate tool linkage, results preceding their calls, and invalid tool message roles before staging. An unanswered call followed by later user/assistant conversational content blocks with `unfinished-tool-call`. A trailing unanswered call is retained in portable records and the raw archive with `interrupted: true`, omitted by `projectConversation` from the destination session, and reported with an `interrupted-tool-call-dropped` warning naming its call IDs. Tool-only rows and runtime metadata do not count as later conversation. Keep completed parallel calls, surrounding text and independently ordered results intact; never fabricate results, reorder history or replay tools. Busy source turns still defer before extraction.
- Retain original bytes and unknown records in a recoverable archive. Signed or encrypted reasoning is native evidence, not valid foreign reasoning; do not forge signatures or replay tool execution.
- Track native session IDs separately per provider and keep the active resume ID bound to the active provider. Import only intervening records on a return switch, using stable source identity and checkpoints rather than text deduplication.

#### Memory and resource discovery

- Document the memory root, account/config overrides, indexing, evidence links, and how the destination discovers imported knowledge. Copying a memory file does not prove the provider loads it.
- Use three-way memory/resource synchronization. Preserve conflicting edits and deletion tombstones instead of overwriting by timestamp. Scope migration to owned conversations and selected knowledge; do not copy unrelated account data or credentials.
- Share portable instruction and skill bodies where discovery rules permit it. Preserve existing symlinks and relative resources; project instructions must not be loaded twice.
- Translate provider-specific skill/subagent metadata into the destination's supported format. Record unsupported hooks, tool restrictions, runtime dependencies, and model settings; symlinking different definition formats does not provide equivalent behavior.

The current bridge archives project instruction bodies, skill scripts/assets and custom subagent definitions, plus exact selected user-level resources. Effective `CLAUDE_CONFIG_DIR`/`CODEX_HOME`, settings overrides and Git repository/worktree memory identity are resolved by the host. Account-global generated summaries, credentials, hooks, MCP and account-wide databases are excluded. A shared account-level memory directory requires an explicit resource selection. Project memory is not archived, because it is never moved.

Claude's project memory folder is the one store. A switch never copies it: `resolveProjectMemory()` finds the folder, and the commit writes it to the agent record as `projectKnowledge.memoryDirectory`, together with the live paths of the instructions, skills and subagents the destination does not load by itself (`buildProjectKnowledge()` in `src/shared/maestro-lib/translation/knowledge-binding.ts`). A switch back has no memory to merge, since both providers wrote to the same files. A Claude destination gets no memory pointer, because Claude loads its own. `projectKnowledge` is a per-provider setting (`ProviderAgentOverrides`), so a switch of one tab stores it under `providerOverrides[<provider>]` and leaves the agent's own provider alone; read it through `providerOverridesFor()` or `projectTabProvider()`.

Every launch names those paths, native resume included: `buildAgentLaunchPlan()` through its `projectKnowledge` input for the CLI, Cue and the runtime, `prepareGroupChatSpawn()` for group chats and consults, and `handle-spawn.ts` for the desktop. There is no environment variable. A new launch surface must pass `projectKnowledge` from the agent record. The Memory Viewer shows the shared folder for a switched agent. Actual recall remains unverified.

The paths belong to one computer. For an SSH agent they are the remote's, and `projectKnowledge.remoteHost` holds the hash of the SSH config they were read through. A local launch ignores such a record. An SSH launch hands `plan.projectKnowledge` to `wrapSpawnWithSsh()`, which checks the host and the memory folder there (`bindRemoteProjectKnowledge()`) before it names them in the prompt. On a mismatch the turn runs without them and a warning is logged. A prompt-file launch (Grok) over SSH carries none.

Older builds copied memory to `provider-knowledge/<agent-hash>/<operation-id>/` and bound the copy with `MAESTRO_TRANSLATION_KNOWLEDGE`. `src/main/stores/migrations/provider-knowledge-binding.ts` merges each bound copy into the real folder at startup and removes the variable. The copies stay on disk. An SSH agent's copy is on its host, which the startup migration does not read: that agent shares live memory from its next switch.

Native project resource installation is opt-in for each switch: `TranslationScope.projectResourcesIntoRepo` defaults to false. Edit Agent exposes the unchecked "Also install skills and subagents into the project (git-excluded)" checkbox; CLI uses `update-agent <id> --provider <type> --project-resources` through the same service. With installation off, one `resource-not-projected` info note lists omitted native paths; the launch still names their live paths, which does not provide native skill/subagent execution.

When opted in, single project instructions share an existing body through a relative `AGENTS.md` or `CLAUDE.md` alias when safe. When both project entry points exist, each retains its authored filename and the launch names the one the destination does not load by itself, preserving relative references. Distinct bodies carry an `instruction-semantics-unverified` warning through the existing limitation review gate: byte reconciliation cannot prove that natural-language rules agree or assign precedence. A different body at the same destination path still blocks without overwriting it. Portable skills use `.agents/skills` for Codex or `.claude/skills` for Claude. Supported subagents become `.codex/agents/*.toml` or `.claude/agents/*.md`; YAML/TOML are parsed, not split with regex. Preserve original metadata and bytes; unsupported execution/model/tool/memory/hook settings prevent native installation of that definition and its skill assets. Owner execute bits are retained for scripts. Symlink directory contents require explicit selection, and target escapes/conflicts block.

Each installed path gets an anchored entry relative to the repository top in a Maestro-marked block in `<git common dir>/info/exclude`. This is a repository-local ignore rule on the provider host, not a committed `.gitignore` change, and does not untrack files already in Git. The exclude edit is journaled; rollback removes its own entries while preserving later user entries and refuses changed ownership or markers. Outside Git, installation still proceeds with a `resource-git-exclude-unavailable` info note and no exclude edit.

#### Switching, recovery, and certification

Nested file links outside the project or selected resource subtree retain link evidence with a limitation; their unselected bodies are not imported. Explicit user-resource selections must resolve inside the approved resource category, so a skill alias cannot import account credentials. Missing explicit resources block rather than silently disappearing from the selected payload.

Native transcript reads and their pre-commit rechecks use `assertTranslationTarget` against the selected source, parked destination or checkpoint account root. Matching bytes do not authorize a link outside that account. Owned native projections stay inside the project, and collection limitations remain in the return-trip plan. Journals that name a `provider-knowledge/<agent-hash>/<operation-id>/` directory come from older builds: recovery and rollback still confine those writes to their root (`translationWriteRoot()`), and nothing new is written there.

- Stage all selected tabs/resources, read back the destination, and commit provider/session mappings only after successful migration. `commitTranslationSession` rechecks each tab's native source ID against its staged mapping, including closed tabs and the saved inventory; changed IDs refuse the commit. Already applied destination mappings remain idempotent for lifecycle/IPC delivery. Keep the source active on failure and retain a recoverable operation journal.
- Defer migration commit until active source turns settle. The shared renderer client resumes saved deferrals after reload, retaining the original warning acceptance and verification state. Store and compare only complete accepted warning entries using `canonicalJson`, including tab, artifact, severity and message; a matching warning code alone does not authorize changed evidence. Legacy code/artifact-only acceptance requires renewed review when warnings remain. Plans with no warnings, including info-only plans, require no acceptance flag; new or changed warnings require another review before apply, while changed info does not. Preserve final events, queued messages, tab IDs, closed histories, drafts, and file tabs; never delete them to avoid an invalid resume ID.
- Treat support as directional, versioned, and specific to the selected payload. Suppress warnings only for a validated complete conversion; unsupported directions, missing attachments, memory conflicts, capability differences, and context limits require an accurate limitation report.
- Update adapter, sync, recovery, and CLI/UI parity tests with implementation changes. Native resume and repeated round-trip evidence are required before declaring a direction verified; lint or authored tests alone do not certify conversion. Follow the user's authorization for test execution.

The local archive is `app.getPath('userData')/provider-translations`, separate from synced Session data. Journals retain original bytes, backups, hashes, lineage, tombstones, scoped account roots and owned native artifacts. Cross-process agent/project migration locks and source liveness/hash rechecks precede mutation; arbitrary outside provider processes are not locked by Maestro. Claude writes exclusively created linked transcripts. Codex uses `thread/start` plus persisted `thread/inject_items`, refuses tools/approvals, and requires matching rollout readback; it does not write SQLite or fall back to context-free `exec`. The scoped native importer and paginated history reader are reusable utilities; a paginated-only projection without a complete native rollout blocks conversion.

Keep queued messages, drafts, file tabs and closed/snoozed History. Queued messages retain and run with their captured provider/model/effort; a later agent-wide switch does not replace that snapshot with destination defaults. Native source IDs are parked using the existing `providerSessions` invariant. Original History IDs, including those attached to open tabs, follow translated mappings on later hops; deferred identities resolve lazily through `resolveHistorySession()`. An entry with unresolved native ownership remains recorded and refuses resume under the wrong provider. Recovery can finalize an already staged/committed operation without replaying an uncertain RPC. Rollback before commit restores only unchanged owned files/backups; Codex threads/indexes remain for inspection. Committed operations and later native work cannot be deleted by rollback. Use a new reverse migration to switch back.

Journals persist `destinationObserved` hashes during staged readback, before mapping commit. Recovery uses this saved baseline instead of treating later native edits or turns as already synchronized; an already committed journal missing that baseline requires inspection. An unfinished or failed operation must be recovered or rolled back before a new plan/apply. The library also guards direct apply retries: a committed journal returns its saved result without native writes, while any other non-planned journal or existing mapping/write requires recovery or rollback without replacing its evidence. Status/recovery default to the persisted agent operation ID. An explicit `planId` may inspect historical journals with status; recovery/rollback cannot replace a different current operation. A committed journal remains ineligible for rollback after later switches replace its active ID.

The Codex import channel uses `buildAgentEnvironment` with destination provider defaults, global settings and destination environment overrides, then pins the planned `CODEX_HOME`. It must use the same configured credentials and launch environment as the destination provider, without carrying source-specific session overrides into the import. The host opens it for a ready plan with no warnings or explicitly accepted warnings; info entries need no acceptance. Blocked, deferred, no-op and unaccepted-warning plans do not start the channel. A certified complete plan does not require an acceptance flag.

After each plan is built, the host calls the existing main-process Sentry `captureMessage()` once at info level with the stable message `provider-translation-plan`. Its extra payload contains exactly `sourceProvider`, `destinationProvider`, `sourceVersion`, `destinationVersion`, `status`, `verification` and `limitationCounts`. Counts are grouped by `info`, `warning` and `block`, then by limitation code. No limitation messages, paths, tab/session/agent IDs or conversation content are included. These events measure plan outcomes, not completed switches or native-resume certification.

The host preserves a reviewed `planId` after refreshing and matching its fingerprint, rather than allocating a second operation on apply. A retry with that ID reads the durable journal before opening an import channel. Only the current, settled committed operation returns its saved result; a historical commit requires status inspection, and unfinished staging, mappings or write intents require recovery/rollback. A commit whose persisted agent state still needs settlement also requires recovery.

Creation intents keep `created: false` until exclusive file or alias creation succeeds. Resource bodies and discovery indexes use the same journaled writer in maestro-lib; rollback refuses unproved ownership even for matching bytes or dangling links. Archive writes and journal reloads validate backup hashes from projections, resource writes and native mappings; retain their original bytes separately. Direct library rollback also checks every backup hash before restoring or deleting any target. Validate rollback targets against their selected roots even when the files are absent. A backup may restore an absent file only when the journal records its deletion; a file removed after staging requires inspection. CLI and its web response bridge allow migration staging to finish beyond the ordinary settings timeout. A response timeout is uncertain completion, so inspect `--migration status` before retrying.

### Step 8: Test Your Integration

```bash
# Run dev build
npm run dev

# Create a session with your agent
# 1. Open Maestro
# 2. Create new session, select your agent
# 3. Send a message
# 4. Verify output displays correctly
# 5. Test session resume (if supported)
# 6. Test read-only mode (if supported)
```

---

## Implementation Details

### Message Display Classification

Agents may emit **intermediary messages** (streaming, tool calls) and **result messages** (final response). Configure display behavior via `supportsResultMessages`:

| supportsResultMessages | Behavior                                                     |
| ---------------------- | ------------------------------------------------------------ |
| `true`                 | Only show result messages prominently; collapse intermediary |
| `false`                | Show all messages as they stream                             |

### CLI Argument Builders

The `AgentConfig` supports several argument builder patterns:

```typescript
interface AgentConfig {
	// Static arguments always included
	args: string[];

	// Subcommand prefix for batch mode (e.g., ['run'] for opencode)
	batchModePrefix?: string[];

	// Arguments for JSON output
	jsonOutputArgs?: string[];

	// Function to build resume arguments
	resumeArgs?: (sessionId: string) => string[];

	// Arguments for read-only mode
	readOnlyArgs?: string[];
}
```

### ParsedEvent Types

Your output parser should emit these normalized event types. See [`src/main/parsers/agent-output-parser.ts`](src/main/parsers/agent-output-parser.ts) for the canonical `ParsedEvent` interface definition.

Key event types:

- `init` - Agent initialization (may contain session ID, available commands)
- `text` - Text content to display to user
- `tool_use` - Agent is using a tool (file read, bash, etc.)
- `result` - Final result/response from agent
- `error` - Error occurred
- `usage` - Token usage statistics
- `system` - System-level messages (not user-facing content)

Import the interface directly rather than defining your own:

```typescript
import { type ParsedEvent } from './agent-output-parser';
```

---

## Error Handling

Maestro has unified error handling for agent failures. Your agent should integrate with this system.

### Error Types

| Error Type          | When to Detect                  |
| ------------------- | ------------------------------- |
| `auth_expired`      | API key invalid, login required |
| `token_exhaustion`  | Context window full             |
| `rate_limited`      | Too many requests               |
| `network_error`     | Connection failed               |
| `agent_crashed`     | Non-zero exit code              |
| `permission_denied` | Operation not allowed           |

### Adding Error Detection

In your output parser, implement the `detectError` method:

```typescript
detectError(line: string): AgentError | null {
  for (const [errorType, patterns] of Object.entries(YOUR_AGENT_ERROR_PATTERNS)) {
    for (const pattern of patterns) {
      if (pattern.test(line)) {
        return {
          type: errorType as AgentError['type'],
          message: line,
          recoverable: errorType !== 'agent_crashed',
          agentId: 'your-agent',
          timestamp: Date.now(),
        };
      }
    }
  }
  return null;
}
```

---

## Testing Your Agent

### Unit Tests

<!-- doc-refs-ignore -->

Create `src/__tests__/parsers/your-agent-output-parser.test.ts`:

```typescript
import { YourAgentOutputParser } from '../../main/parsers/your-agent-output-parser';

describe('YourAgentOutputParser', () => {
	const parser = new YourAgentOutputParser();

	it('parses text events', () => {
		const line = '{"type": "your_text_event", "sessionId": "123", "content": "Hello"}';
		const event = parser.parseJsonLine(line);

		expect(event).toEqual({
			type: 'text',
			sessionId: '123',
			text: 'Hello',
			raw: expect.any(Object),
		});
	});

	it('extracts session ID', () => {
		const event = { type: 'text', sessionId: 'abc-123', raw: {} };
		expect(parser.extractSessionId(event)).toBe('abc-123');
	});

	it('detects auth errors', () => {
		const error = parser.detectError('Error: authentication failed');
		expect(error?.type).toBe('auth_expired');
	});
});
```

### Integration Testing Checklist

- [ ] Agent appears in agent selection dropdown
- [ ] New session starts successfully
- [ ] Output streams to AI Terminal
- [ ] Session ID captured and displayed
- [ ] Token usage updates (if applicable)
- [ ] Session resume works (if applicable)
- [ ] Read-only mode works (if applicable)
- [ ] Error modal appears on auth/token errors
- [ ] Auto Run works with your agent

---

## Supported Agents Reference

### Claude Code ✅ Fully Implemented

| Aspect           | Value                                |
| ---------------- | ------------------------------------ |
| Binary           | `claude`                             |
| JSON Output      | `--output-format stream-json`        |
| Resume           | `--resume <session-id>`              |
| Read-only        | `--permission-mode plan`             |
| Session ID Field | `session_id` (snake_case)            |
| Session Storage  | `~/.claude/projects/<encoded-path>/` |

**Implementation Status:**

- ✅ Output Parser: `src/shared/maestro-lib/parsers/claude-output-parser.ts`
- ✅ Session Storage: `src/main/storage/claude-session-storage.ts`
- ✅ Error Patterns: `src/main/parsers/error-patterns.ts`
- ✅ All capabilities enabled

**JSON Event Types:**

- `system` (init) → session_id, slash_commands
- `assistant` → streaming content
- `result` → final response, modelUsage

---

### OpenCode ✅ Implemented

| Aspect           | Value                                                         |
| ---------------- | ------------------------------------------------------------- |
| Binary           | `opencode`                                                    |
| JSON Output      | `--format json`                                               |
| Resume           | `--session <session-id>`                                      |
| Read-only        | `--agent plan`                                                |
| Session ID Field | `sessionID` (camelCase)                                       |
| Session Storage  | ✅ File-based (see below)                                     |
| YOLO Mode        | ✅ Auto-enabled in batch mode                                 |
| Model Selection  | `--model provider/model`                                      |
| Config File      | `~/.config/opencode/opencode.json` or project `opencode.json` |

**YOLO Mode (Auto-Approval) Details:**

OpenCode automatically approves all tool operations in batch mode (`opencode run`). Per [official documentation](https://opencode.ai/docs/permissions/):

- **Batch mode behavior:** "All permissions are auto-approved for the session" when running non-interactively
- **No explicit flag needed:** Unlike Claude Code's `--dangerously-skip-permissions`, OpenCode's `run` subcommand inherently auto-approves
- **Permission defaults:** Most tools run without approval by default; only `doom_loop` and `external_directory` require explicit approval in interactive mode
- **Configurable permissions:** Advanced users can customize via `opencode.json` with granular tool-level controls (`allow`, `ask`, `deny`)
- **Read-only operations:** Tools like `view`, `glob`, `grep`, `ls`, and `diagnostics` never require approval

This makes OpenCode suitable for Maestro's batch processing use case without additional configuration.

**Session Storage Details:**

OpenCode stores session data in `~/.local/share/opencode/storage/` with the following structure:

```
~/.local/share/opencode/
├── log/                          # Log files
├── snapshot/                     # Git-style snapshots
└── storage/
    ├── project/                  # Project metadata (JSON per project)
    │   └── {projectID}.json      # Contains: id, worktree path, vcs info, timestamps
    ├── session/                  # Session metadata (organized by project)
    │   ├── global/               # Sessions not tied to a specific project
    │   │   └── {sessionID}.json  # Session info: id, version, projectID, title, timestamps
    │   └── {projectID}/          # Project-specific sessions
    │       └── {sessionID}.json
    ├── message/                  # Message metadata (organized by session)
    │   └── {sessionID}/          # One folder per session
    │       └── {messageID}.json  # Message info: role, time, model, tokens, etc.
    └── part/                     # Message parts (content chunks)
        └── {messageID}/          # One folder per message
            └── {partID}.json     # Part content: type (text/tool/reasoning), text, etc.
```

**Key findings:**

- **CLI Commands:** `opencode session list`, `opencode export <sessionID>`, `opencode import <file>`
- **Project IDs:** SHA1 hash of project path (e.g., `ca85ff7c488724e85fc5b4be14ba44a0f6ce5b40`)
- **Session IDs:** Format `ses_{base62-ish}` (e.g., `ses_4d585107dffeO9bO3HvMdvLYyC`)
- **Message IDs:** Format `msg_{base62-ish}` (e.g., `msg_b2a7aef8d001MjwADMqsUcIj3k`)
- **Export format:** `opencode export <sessionID>` outputs complete session JSON with all messages and parts
- **Message parts include:** `text`, `reasoning`, `tool`, `step-start`, etc.
- **Token tracking:** Available in message metadata with `input`, `output`, `reasoning`, and cache fields

**Implementation Status:**

- ✅ Output Parser: `src/shared/maestro-lib/parsers/opencode-output-parser.ts`
- ✅ Session Storage: `src/main/storage/opencode-session-storage.ts` (SQLite `opencode.db`, with the JSON layout above as a fallback)
- ✅ Error Patterns: `OPENCODE_ERROR_PATTERNS` in `src/shared/agentErrorPatterns.ts`
- ✅ Capabilities: resume, session storage, read-only, images, and model selection enabled in `src/shared/maestro-lib/providers/capabilities.ts`
- ⚠️ SSH remote history reads only the JSON layout. A remote install that keeps its sessions only in `opencode.db` lists no sessions.

**JSON Event Types:**

- `step_start` → session start (includes snapshot reference)
- `text` → streaming content
- `reasoning` → model thinking/chain-of-thought
- `tool` → tool invocations with state (running/complete)
- `step_finish` → tokens, completion

**Provider & Model Configuration:**

OpenCode supports 75+ LLM providers including local models via Ollama, LM Studio, and llama.cpp. Configuration is stored in:

- **Global config:** `~/.config/opencode/opencode.json`
- **Per-project config:** `opencode.json` in project root
- **Custom path:** Via `OPENCODE_CONFIG` environment variable

Configuration files are merged, with project config overriding global config for conflicting keys.

**Ollama Setup Example:**

```json
{
	"$schema": "https://opencode.ai/config.json",
	"model": "ollama/qwen3:8b-16k",
	"provider": {
		"ollama": {
			"npm": "@ai-sdk/openai-compatible",
			"name": "Ollama (local)",
			"options": {
				"baseURL": "http://localhost:11434/v1"
			},
			"models": {
				"qwen3:8b-16k": {
					"name": "Qwen3 8B",
					"tools": true
				}
			}
		}
	}
}
```

**Key Configuration Options:**

- `npm`: Provider package (use `@ai-sdk/openai-compatible` for OpenAI-compatible APIs)
- `options.baseURL`: API endpoint URL
- `models.<id>.tools`: Enable tool calling support (critical for agentic use)
- `models.<id>.limit.context`: Max input tokens
- `models.<id>.limit.output`: Max output tokens

**Context Window Configuration (Ollama):**

Ollama defaults to 4096 context regardless of model capability. To increase context:

```bash
# Create a model variant with larger context
ollama run qwen3:8b
/set parameter num_ctx 16384
/save qwen3:8b-16k
```

Then reference the custom model name in OpenCode config.

**Other Local Provider Examples:**

```json
// LM Studio
"lmstudio": {
  "npm": "@ai-sdk/openai-compatible",
  "options": { "baseURL": "http://127.0.0.1:1234/v1" }
}

// llama.cpp
"llamacpp": {
  "npm": "@ai-sdk/openai-compatible",
  "options": { "baseURL": "http://127.0.0.1:8080/v1" }
}
```

**Model Selection Methods:**

1. **Command-line:** `opencode run --model ollama/qwen3:8b-16k "prompt"`
2. **Config file:** Set `"model": "provider/model"` in opencode.json
3. **Interactive:** Use `/models` command in interactive mode

Model ID format: `provider_id/model_id` (e.g., `ollama/llama2`, `anthropic/claude-sonnet-4-5`)

**Maestro Integration Considerations:**

Since OpenCode supports multiple providers/models, Maestro should consider:

1. **Model selection UI:** Add model dropdown when OpenCode is selected, populated from config or `opencode models` command
2. **Default config generation:** Optionally generate `~/.config/opencode/opencode.json` for Ollama on first use
3. **Per-session model:** Pass `--model` flag based on user selection
4. **Provider status:** Detect which providers are configured and available

**Documentation Sources:**

- [OpenCode Config Docs](https://opencode.ai/docs/config/)
- [OpenCode Providers Docs](https://opencode.ai/docs/providers/)
- [OpenCode Models Docs](https://opencode.ai/docs/models/)

---

### Kilo (KiloCode) 🔄 Fork of OpenCode

| Aspect           | Value                                                 |
| ---------------- | ----------------------------------------------------- |
| Binary           | `kilo`                                                |
| npm package      | `@kilocode/cli`                                       |
| JSON Output      | `--format json`                                       |
| Resume           | `--session <session-id>`                              |
| Read-only        | `--agent plan`                                        |
| Session ID Field | `sessionID` (camelCase)                               |
| Session Storage  | ✅ `~/.local/share/kilo/kilo.db` or `storage/`        |
| YOLO Mode        | ✅ Auto-enabled in batch mode (`KILO_CONFIG_CONTENT`) |
| Model Selection  | `--model provider/model`                              |
| Config File      | `~/.config/kilo/kilo.json` or project `kilo.json`     |

[Kilo](https://github.com/Kilo-Org/kilocode) is a fork of OpenCode. The `run`
subcommand, the CLI flags, the JSONL event stream, and the on-disk session
layout are all identical - only the binary name, the data directory, the
database filename, and the config environment variable are rebranded. Maestro
therefore implements Kilo as a thin layer over the OpenCode integration rather
than as a parallel copy:

- **Parser:** `KiloOutputParser` (`src/shared/maestro-lib/parsers/kilo-output-parser.ts`)
  subclasses `OpenCodeOutputParser` and overrides only `agentId`.
- **Session storage:** `KiloSessionStorage`
  (`src/main/storage/kilo-session-storage.ts`) subclasses
  `OpenCodeSessionStorage` and supplies an `OpenCodeStorageBrand` of
  `{ dirName: 'kilo', dbFileName: 'kilo.db' }`. Every local, remote, and SQLite
  path is derived from that one value.
- **Error patterns:** Kilo reuses `OPENCODE_ERROR_PATTERNS` verbatim - the
  messages are brand-neutral, so sharing the set is what stops the two from
  drifting apart.
- **Capabilities:** mirror OpenCode's entry exactly.

**Read the OpenCode section above** for the JSON event types, the storage
layout, the YOLO mode details, and the provider and model configuration. Those
subsections apply to Kilo with `opencode` swapped for `kilo`. The OpenCode
SSH history limit applies too.

**Known gaps** (OpenCode-only for now, tracked as follow-ups):

- Model discovery reads `kilo models` but does not additionally parse
  `kilo.json`, so a provider defined purely in config must be typed into the
  Model field by hand.
- No custom slash-command discovery from `.kilo/commands/` (the built-in
  command set is wired up).
- No Coworking MCP installer and no `MCP_CONFIG_BY_AGENT` entry.
- History honors `KILO_DB` only when Maestro's own process inherits it. A
  `KILO_DB` set in the agent's custom env vars, and the per-channel
  `kilo-<channel>.db` files, are not seen: Maestro then reads the default
  `~/.local/share/kilo/kilo.db` (or the `XDG_DATA_HOME` equivalent).
- SSH remote history reads only the JSON layout, as for OpenCode. A remote
  install that keeps its sessions only in `kilo.db` lists no sessions.
- A read-only turn replaces `KILO_CONFIG_CONTENT` with the permission-only
  payload, as OpenCode does with `OPENCODE_CONFIG_CONTENT`. Keep provider
  credentials in `kilo.json` or the stored provider login, not only in that
  variable.

**Provider switching:** Kilo has no translation adapter and no entry in
`src/shared/maestro-lib/translation/support.ts`. Switching an agent to or from
Kilo carries no sessions, memories, instructions, skills, or custom subagents
in either direction. The switch starts a fresh provider session, and the
switching warning stays in place.

**Verification status:** the `KILO_CONFIG_CONTENT` variable
([flag.ts](https://github.com/Kilo-Org/kilocode/blob/main/packages/core/src/flag/flag.ts))
and the `kilo.db` filename
([db.ts](https://github.com/Kilo-Org/kilocode/blob/main/packages/opencode/src/storage/db.ts))
are confirmed in the KiloCode source.
Maestro has not yet run a shipping Kilo binary. The OpenCode parity above is
proven by tests over the shared code paths and OpenCode-format fixtures, not
by a recorded Kilo session, so treat it as unverified for any specific Kilo
version.

---

### Gemini CLI 📋 Superseded

**Status:** Not shipping. Hidden from the UI, kept only for type/back-compat.

Google's terminal agent story moved to Antigravity CLI (`agy`). See
[Antigravity CLI](#antigravity-cli--implemented-unverified-against-a-live-binary) below for
the shipping integration.

---

### Codex ✅ Fully Implemented

| Aspect           | Value                                                             |
| ---------------- | ----------------------------------------------------------------- |
| Binary           | `codex`                                                           |
| JSON Output      | `--json`                                                          |
| Batch Mode       | `exec` subcommand                                                 |
| Resume           | `resume <thread_id>` (v0.30.0+)                                   |
| Read-only        | `--sandbox read-only`                                             |
| YOLO Mode        | `--dangerously-bypass-approvals-and-sandbox` (enabled by default) |
| Session ID Field | `thread_id` (from `thread.started` event)                         |
| Session Storage  | `~/.codex/sessions/YYYY/MM/DD/*.jsonl`                            |
| Context Window   | 128K tokens                                                       |
| Pricing          | o4-mini: $1.10/$4.40 per million tokens (input/output)            |

**Implementation Status:**

- ✅ Output Parser: `src/main/parsers/codex-output-parser.ts` (42 tests)
- ✅ Session Storage: `src/main/storage/codex-session-storage.ts` (8 tests)
- ✅ Error Patterns: `src/main/parsers/error-patterns.ts` (25 tests)
- ✅ All capabilities enabled

**JSON Event Types:**

- `thread.started` → session_id (`thread_id`), initialization
- `turn.started` → processing indicator
- `item.completed (agent_message)` → final text response
- `item.completed (reasoning)` → model thinking (partial text)
- `item.completed (tool_call)` → tool invocation
- `item.completed (tool_result)` → tool output
- `turn.completed` → token usage (`input_tokens`, `output_tokens`, `reasoning_output_tokens`, `cached_input_tokens`)

**Unique Features:**

- **Reasoning Tokens:** Reports `reasoning_output_tokens` separately from `output_tokens`, displayed in UI
- **Three Sandbox Levels:** `read-only`, `workspace-write`, `danger-full-access`
- **Cached Input Discount:** 75% discount on cached input tokens ($0.275/million)
- **YOLO Mode Default:** Full system access enabled by default in Maestro

**Command Line Pattern:**

```bash
# Basic execution
codex exec --json -C /path/to/project "prompt"

# With YOLO mode (default in Maestro)
codex exec --json --dangerously-bypass-approvals-and-sandbox -C /path/to/project "prompt"

# Resume session
codex exec --json resume <thread_id> "continue"
```

**Documentation Sources:**

- [Codex CLI GitHub](https://github.com/openai/codex)
- [OpenAI API Pricing](https://openai.com/api/pricing/)

---

### Copilot-CLI ✅ Fully Implemented

**Status:** Beta (shipped in RC; marked beta via `BETA_AGENTS` in `src/shared/agentMetadata.ts`)

- **Agent ID:** `copilot-cli`
- **Binary:** `copilot`
- **CLI Flags:** `-p/--prompt`, `--output-format json`, `--continue`, `--resume[=session-id]`, `--allow-tool`, `--deny-tool`, `--no-ask-user`, `--model`
- **Output Parser:** `src/shared/maestro-lib/parsers/copilot-output-parser.ts` - handles concatenated JSONL (no newline separators), `assistant.message_delta` / `assistant.message` / `assistant.reasoning*` / `tool.execution_start|complete` / `session.shutdown` / `result` events, and per-process tool-name tracking.
- **Session Storage:** `src/main/storage/copilot-session-storage.ts` - reads `~/.copilot/session-state/<session-id>/workspace.yaml` + `events.jsonl`, supports local and SSH-remote.
- **Error Patterns:** auth failures, rate limiting, token exhaustion (7 variants), network errors, model-availability errors, session-not-found.
- **Model Discovery:** Fetches the `github-copilot` model list from [models.dev](https://models.dev) (3s timeout) and merges it with the user's configured model from `~/.copilot/config.json`. See `readCopilotConfiguredModel` / `fetchCopilotModelsFromApi` in `src/main/agents/detector.ts`.
- **Known Limitations:** Interactive PTY mode does not go through `wrapSpawnWithSsh()`, so interactive Copilot-CLI over SSH is not supported. Batch mode (`-p`) works over SSH.

---

### Grok CLI (Beta, tier-1 qualification pending)

**Status:** Beta (`BETA_AGENTS` in `src/shared/agentMetadata.ts`). The integration is implemented and covered by deterministic suites, but no Grok binary is qualified: `GROK_CAPABILITY_EVIDENCE.qualifiedVersions` in `src/shared/maestro-lib/providers/capabilities.ts` is empty, and every live qualification case is `not-run`; promotion out of Beta waits on a qualification run of `scripts/grok-qualification/harness.ts` against a pinned Grok binary. Nothing below means every Grok flag or feature is enabled, and no route is a certified security boundary.

| Aspect            | Value                                                                                                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Package / binary  | Official `@xai-official/grok` (repository `xai-org/grok-build`), executable `grok`. Not a community `grok-cli` package; there is no separate `grok-cli` provider ID          |
| Candidate version | 1.0.70 (pinned candidate, not qualified). Older facts below were observed on 0.2.93, 1.0.5 and 1.0.41 and are labeled as such                                                |
| Platforms         | Advertised candidates darwin-arm64, darwin-x64, linux-arm64, linux-x64, win32-x64, win32-arm64. All six are `not-run`; none is a supported-platform claim                    |
| Headless route    | `grok --cwd <dir> --output-format streaming-json --prompt-file <owned .json> [--resume <id>] [-m <model>] [--reasoning-effort <level>]`, full-access or read-only turns only |
| ACP route         | `grok agent stdio`, JSON-RPC over stdio (`src/shared/maestro-lib/grok/`), standard-permission turns, local target only                                                       |
| Prompt delivery   | Owned ACP-JSON prompt file (`promptFile.format: 'acp-json'`); `-p`, `--single`, `--prompt-json` are exclusive with it. No stdin prompt (`supportsPromptViaStdin: false`)     |
| Full access       | `--always-approve` (`batchModeArgs === yoloModeArgs`)                                                                                                                        |
| Read-only         | `--permission-mode plan --deny Bash(*)` (observed on 1.0.5; containment unqualified, finding A11-F05)                                                                        |
| Session ID        | `sessionId` (UUIDv7) on the final `end` event of the headless stream; ACP announces it at session allocation                                                                 |
| Session storage   | `$GROK_HOME/sessions/<percent-encoded-cwd>/<session-uuid>/` (`summary.json`, `chat_history.jsonl`, `usage.json`), local and SSH-remote                                       |
| Context window    | `0` (unknown) in `DEFAULT_CONTEXT_WINDOWS` until the selected model and account report a qualified window; the per-agent setting overrides it                                |
| Models / effort   | `-m <model>`, `--reasoning-effort <level>`. Both default to empty (inherit the CLI default). Options come from an owned ACP observation, otherwise the configured value only |

**Where the implementation lives (canonical shared library first):**

- Definition and capabilities: `src/shared/maestro-lib/providers/definitions.ts`, `src/shared/maestro-lib/providers/capabilities.ts` (`AGENT_CAPABILITIES.grok`, `GROK_CAPABILITY_EVIDENCE`, `GROK_DIRECTORY_GRANT_SUPPORT`). `src/main/agents/definitions.ts` and `capabilities.ts` are re-exports.
- Headless output parser: `src/shared/maestro-lib/parsers/grok-output-parser.ts`; error patterns in `src/shared/maestro-lib/parsers/error-patterns.ts`.
- Route selector: `src/shared/maestro-lib/grok/route.ts` (`selectGrokRoute`, `beginGrokAcpNegotiation`, `completeGrokAcpNegotiation`, contract `grok-route-contract/v1`).
- ACP transport: `src/shared/maestro-lib/grok/acp-protocol.ts`, `acp-client.ts`, `acp-session.ts`, `acp-requests.ts`, `acp-events.ts`, `acp-turn.ts` (`startGrokAcpTurn`).
- Consumers: desktop `src/main/process-manager/spawners/GrokAcpSpawner.ts` (routed by `ProcessManager`), headless runtime/CLI/Cue through `src/shared/maestro-lib/turns/run-agent-turn.ts`. Spawn-selection staleness: `src/shared/grokSpawnSelection.ts`.
- Native history: `src/main/storage/grok-session-storage.ts`. Model/effort discovery: `AgentDetector.discoverGrokOptions()` in `src/main/agents/detector.ts`. Account roots: `src/shared/providerProfiles.ts`, `src/shared/agentAccountDir.ts`.
- Qualification harness (no live run without authorization): `scripts/grok-qualification.mjs`, `scripts/grok-qualification/harness.ts`.

**Routes and what each refuses.** Every standard-permission turn and every native slash command asks the one selector (`selectGrokRoute()` through `beginGrokAcpNegotiation()`); there is no fallback in either direction. Other full-access and read-only turns launch the native headless CLI directly and never reach the selector.

- **Native headless** runs full-access and read-only turns. It answers native permission prompts by itself and has no reply channel, so it never carries a standard-permission turn, an ask-back question or a native slash command. It has no version gate: Maestro does not probe the binary version for this route, so any installed Grok is attempted and a broken build fails at run time with the CLI's own error. Only ACP binds a version, the one its `initialize` reports (`acp-version-unbound`).
- **ACP (`grok agent stdio`)** carries standard-permission turns. The process negotiates `initialize`, and the driver re-runs the selector over the negotiated protocol version, agent version, `loadSession`, image and command advertisement before any prompt is sent. On the desktop a standalone turn's permission requests reach the person through the permission relay prompt for that tab (only an explicit Allow answers `allow_once`; deny, timeout, Stop, exit and connection loss all deny). A headless runtime turn (CLI, Cue or Auto Run outside the desktop) has no consent port and is refused (`consent-port`).
- **Structured refusals** (`GrokRouteGap`): `consent-port`, `question-port`, `permission-round-trip`, `ask-back`, `native-command`, `acp-unadvertised`, `acp-protocol-version`, `acp-version-unbound`, `acp-remote-route` (no SSH owner for ACP yet), `acp-images` (the ACP port takes no attachments), `acp-load-session`, `acp-custom-args`. Each names its parity rows.

**Account semantics.** `GROK_HOME` (default `~/.grok`) is the state and transcript root and the profile key Maestro groups by. `GROK_AUTH_PATH` and inline `GROK_AUTH` select credentials independently of that root, so a `GROK_HOME` is not a billing identity: billing-credential resolution returns null for Grok, and profiles whose credential comes from `GROK_AUTH_PATH` or a non-OAuth source are withheld rather than merged. Launches scope `GROK_HOME` through the agent environment. Grok splits its endpoint across three base-URL variables (`GROK_MODELS_BASE_URL`, `GROK_CLI_CHAT_PROXY_BASE_URL`, `GROK_XAI_API_BASE_URL`); auth identity reads them as gateway hints (`src/shared/providerAuthIdentity.ts`), and the env editor masks them and inline `GROK_AUTH` wholly (`isSecretEnvKey()` in `src/shared/agentEnvironment.ts`). A session is bound to `(grok, account ref, host, cwd, native id)`; the desktop ACP route refuses a turn whose account or host ownership is unknown.

**Native history.** `GrokSessionStorage` lists and reads sessions from the selected agent's `GROK_HOME`, filtering projects by the percent-encoded cwd folder before opening files, locally and over SSH. Transcripts carry no per-message timestamps. Token and cost totals come from `usage.json`, whose `inputTokens` includes cached reads (the stream's excludes them), so storage subtracts them. Transcripts are plain JSONL and are not redacted (same OS-user confidentiality model as Claude and Codex).

**Capabilities (true means a builder and consumers exist and the behavior was observed on an older binary or pinned by deterministic suites, never certified):** resume, read-only (see A11-F05), JSON output, session ID, session storage, cost tracking and usage stats (observed on 1.0.41; unknown cost stays unknown, never zero), batch mode, streaming, result messages, model selection, thinking display, context export, inline wizard.

**Withheld or false:** image input on fresh and resumed turns (no host image-bounds producer, so the prompt-file plan refuses image turns rather than falling back to tool reads), context merge (deterministic only), slash commands and group chat moderation, append system prompt, project memory, additional directories (`--cwd` selects one workspace; explicit grants are refused), stream-JSON input, prompt via stdin, combined context window, steering (no in-progress input operation pinned), interactive PTY mode (Maestro drives Grok per turn only).

**Headless stream events** (`--output-format streaming-json`): `thought` (reasoning delta), `text` (answer delta), `tool_call` / `tool_call_update` keyed by `toolCallId` (grok 1.x; readable output comes from the ACP `content` blocks, and a non-zero `rawOutput.exit_code` marks a `completed` shell call failed, observed on 1.0.41), `usage` per model call, `end` (`stopReason`, `sessionId`, `requestId`, turn totals and `total_cost_usd`), `error`. Only `end` reports usage to the session totals; records after a successful terminal are ignored.

**Other known limitations:**

- **No all-tools-off flag:** `--tools ""` is treated as unset and `--disallowed-tools` silently accepts unknown names (observed on 0.2.93), so there is no `noToolsArgs`; tab naming uses read-only args.
- **Wizard discovery is full-access:** `GROK_WIZARD_DISCOVERY_ARGS` in `src/renderer/utils/grokWizard.ts` (`--always-approve --max-turns 8 --no-subagents`); the model can still write under cwd within that budget.
- **Model/effort discovery is local only:** SSH remote contexts return the configured value (`remote-unqualified`). `none` effort needs verified support for the selected model.
- **Auth and rate-limit error patterns are multi-token only:** bare `401` / `429` are not matched. On ACP, JSON-RPC `-32000` reads as `auth_expired`.

**Test evidence.** Deterministic suites cover the parser, session storage, route selector, ACP client/session/turn, desktop spawner, runtime turns, Auto Run, Cue, group chat, capabilities and completeness, plus a Grok-seeded Playwright case (`e2e/grok-agent.spec.ts`). The qualification harness (`scripts/grok-qualification/harness.ts`, case families in `scripts/grok-qualification/case-families.json`) writes one receipt per run. Every native and live case is `not-run`: no disposable account, budget, endpoint authorization or selected binary hash was supplied, so fixtures prove Maestro's adapter behavior, not real provider compliance.

**Command line patterns (as Maestro composes them; unqualified on 1.0.70):**

```bash
# Full-access headless turn
grok --cwd /path/to/project --always-approve --output-format streaming-json --prompt-file /owned/prompt.json

# Resume a session headlessly
grok --cwd /path/to/project --always-approve --output-format streaming-json --resume <session-id> --prompt-file /owned/prompt.json

# Read-only headless turn
grok --cwd /path/to/project --output-format streaming-json --permission-mode plan --deny 'Bash(*)' --prompt-file /owned/prompt.json

# Standard-permission turn (ACP; the driver speaks JSON-RPC on stdio)
grok agent stdio
```

---

### Antigravity CLI ✅ Implemented (verified against agy 1.5.16)

**Status:** Beta (marked beta via `BETA_AGENTS` in `src/shared/agentMetadata.ts`)

Google's terminal coding agent, and the successor to the Gemini CLI effort above.

- **Agent ID:** `antigravity`
- **Binary:** `agy` (installs to `~/.local/bin/agy` on macOS/Linux, `%LOCALAPPDATA%\agy\bin` on Windows)
- **Auth:** Google account. Headless runs reuse cached credentials, so the user must sign in once from an interactive `agy` session on that machine first.

| Aspect             | Value                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------- |
| Batch/headless     | `-p` (aliases `--print`, `--prompt`)                                                  |
| JSON Output        | `--output-format stream-json` (also supports `json`, `text`)                          |
| Resume             | `--conversation <id>` (`--continue` resumes the most recent)                          |
| Session ID Field   | `conversation_id`                                                                     |
| Model Selection    | `--model <slug>`                                                                      |
| Reasoning Effort   | `--effort low\|medium\|high\|xhigh\|max` (per model; read from `agy models` suffixes) |
| Auto-approve tools | `--dangerously-skip-permissions`                                                      |
| Read-only          | `--settings` deny list: `command`, `write_file`, `execute_url`, `mcp` (CLI-enforced)  |
| No tools           | `--settings` deny list that also denies `read_file`, `read_url` (tab naming)          |
| Extra directories  | `--add-dir <path>` (repeatable)                                                       |
| Stdin prompt       | `--input-format stream-json` + one `{"event":"user","message":{"content":...}}` line  |
| Structured output  | `--json-schema <schema>` (`result.structured_output`)                                 |
| Terminal sandbox   | `--sandbox` (terminal commands only; not a write fence)                               |
| Headless timeout   | `--print-timeout` (CLI default none; Maestro defaults to 30m)                         |
| Slash commands     | Skills only: `-p /skills --output-format json` lists them (`command.data.skills`)     |
| Session Storage    | ✅ `conversation_summaries.db` + `conversations/<id>.db`                              |

**Implementation Status:**

- ✅ Output Parser: `src/shared/maestro-lib/parsers/antigravity-output-parser.ts`
- ✅ Step store reader: `src/main/parsers/antigravity-step-store.ts` (thinking and tool results, see below)
- ✅ Error Patterns: `src/main/parsers/error-patterns.ts` (`ANTIGRAVITY_ERROR_PATTERNS`)
- ✅ Session Storage: `src/main/storage/antigravity-session-storage.ts` (local only; SSH remotes show no history)
- ✅ Capabilities: tool events, thinking and images checked on agy 1.2.16; read-only, no-tools, `--add-dir`, stdin input, `--json-schema`, the wizard discovery reply and per-turn usage checked on agy 1.5.16 (2026-11-24); skill discovery and expansion checked on agy 1.5.24 (2026-12-04)

**Stream-JSON Event Types:**

Antigravity discriminates on an `event` key and nests the payload under a property of the
same name, which is why it needs its own parser rather than a Claude-parser subclass:

- `init` → `{ cwd, tools, permission_mode, model, agent }`. Carries no `conversation_id`.
- `step_update` → `{ conversation_id, step_index, state (ACTIVE|DONE), step_type
(user_input|agent_response|tool|checkpoint), text_delta, tool_name, tool_info, usage }`
- `result` → `{ conversation_id, status, response, error, duration_seconds, num_turns, usage }`.
  `error` is present only on failure, so its presence (not the free-form `status` string) is
  what the parser keys off to reclassify a result as an error.

Usage fields are snake_case: `input_tokens`, `output_tokens`, `thinking_tokens`,
`cache_read_tokens`, `total_tokens`. No context window is reported, so the configured
window drives the context meter.

Tool steps carry PascalCase parameters (`CommandLine`, `AbsolutePath`, `TargetFile`). Two
things the stream leaves out are read from agy's own conversation store,
`~/.gemini/antigravity-cli/conversations/<conversation_id>.db` (SQLite, table `steps`, row
`idx` = `step_index`, protobuf `step_payload`):

- **Thinking text.** The stream reports thinking only as `thinking_tokens`. A model step's
  summary is at payload field 20 → 3, already written when the step first appears, and is
  emitted through `ParsedEvent.reasoningText`. agy writes a summary only for longer thinking.
- **Command exit codes.** Every tool step settles `DONE`; a failed `run_command` is only
  visible in the result text stored for the model (field 140 → 2 → 1, "The command exited
  with code N"; from agy 1.6 "Command exited with code N", under a "Duration: 20s" line when
  the command was slow). agy 1.6 also streams that text as `tool_info.output`, so the exit code
  is known without the store. Edits take their diff from the same field; agy 1.6 stores one
  line there ("Made 1 replacement in ..."), not a diff.

The store is optional: an SSH-remote agy keeps it on the remote host, and a missing or
unreadable store just means no thinking text and, before agy 1.6, no exit codes.

**Usage:** each model step reports its own usage once, on `DONE`. `result.usage` equals their
sum only on a conversation's first turn: once a turn is resumed (`--conversation`, argv or
stdin), it is the whole conversation's running total (agy 1.5.16: turn 3 reported 18586 =
14058 + 2276 + 2252 input tokens, `num_turns: 3`). Maestro adds every usage event to the
session totals, so the parser reports usage once, on the result, as the SUM OF THIS TURN'S
STEPS, with the last model step attached as `absoluteUsage` (the context gauge's occupancy).
A resumed turn whose steps reported nothing reports no usage rather than re-counting.

**Read-only and no-tools turns** use a session-only permission deny list (`--settings
'{"permissions":{"deny":[...]}}'`, never saved). agy applies deny rules in every permission
mode, including the `--dangerously-skip-permissions` batch runs use, so the fence is
CLI-enforced: reads answer, while shell commands, file writes inside and outside the
workspace and MCP calls are refused ("Matches user-configured deny rule"). The no-tools list
also denies `read_file` and `read_url`, which gives tab naming a pure text reply. agy reads
the last `--settings` it is given. Neither `--sandbox` (terminal commands only; a file-tool
write outside the workspace went through) nor `--mode plan` (it still ran shell commands
under skip-permissions) is a fence on its own. Rule grammar: `action(target)` from
[the settings schema](https://antigravity.google/schemas/v1/settings.json).

**Prompts over stdin:** there is no raw-stdin prompt (`-p -` sends a literal `-`). With
`--input-format stream-json --output-format stream-json` and no `-p`, agy reads one
`{"event":"user","message":{"content":"..."}}` line per turn; resume, permissions and model
selection behave as with `-p`. The definition declares it as `stdinPromptArgs` plus
`stdinPromptEncoder`, so Windows hosts (and over-long prompts anywhere) keep the embedded
Maestro system prompt off the command line. Only text blocks are accepted, which is why
`supportsStreamJsonInput` stays false and images stay paths in the prompt.

**Models and Auto Run tiers:** `agy models` lists only what the signed-in plan offers, each
model once per effort (`gemini-4-hydrogen-high`). An account without Neon or Carbon refuses
both by name ("not recognized as a known model"), so a `tier="medium"` or `tier="high"` task
would fail there. The desktop Auto Run and Cue check a tier model against the discovered
catalogue first (`unofferedTierModel` in `src/shared/modelTiers.ts`) and, when it is not
offered, keep the agent's model with a warning naming it. The CLI playbook runner has no
catalogue and keeps the mapping.

**Provider translation:** none in either direction. Extraction would be feasible from
`AntigravitySessionStorage`, but agy has no import, and writing its protobuf stores is not
safe, so no destination exists. Project rules (`AGENTS.md`, `GEMINI.md`, `.agents/rules`) are
read by agy natively; it keeps no learned-memory store, so `supportsProjectMemory` is false.

**History** (`AntigravitySessionStorage`) lists from `conversation_summaries.db`, agy's
own index, which also covers headless runs. Many rows carry no `workspace_uris` (519 of 650
on one machine, Maestro-spawned runs among them), so a row's project falls back to
`cache/last_conversations.json` (folder -> last conversation) and then to the `Cwd` of the
conversation's first `run_command`. Subagent conversations (a parent id) are left out.
Every store is opened through `openAntigravityDb()`: read-only when agy's WAL sidecars
exist, read-write with `query_only` when they do not. A plain read-only open of a finished
store CREATES sidecars it cannot remove (one listing left 397 pairs), and a plain
read-write close would checkpoint a WAL agy left behind into its `.db`.
`getSessionPath()` returns `null`, which keeps Antigravity out of the starred-transcript
mirror: the mirror copies one file, and a WAL store's newest steps can still sit in `-wal`.

**Known Limitations:**

- **One account per machine.** State lives in a fixed `~/.gemini/antigravity-cli` and
  credentials in the OS keyring; no documented variable relocates either.
- **No MCP injection.** agy reads `~/.gemini/config/mcp_config.json` and
  `<workspace>/.agents/mcp_config.json`, with no flag or variable for an overlay file, so the
  `MCP_CONFIG_BY_AGENT` entry stays `verified: false`.
- **No mid-turn steering on the CLI route.** `agy acp` (an ACP server) supports steering since
  1.5.0, but Maestro does not drive that route yet.
- **Images ride in the prompt.** There is no attachment flag, and `--input-format stream-json`
  rejects any block that is not text. `imagePromptBuilder` names each temp image path in the
  prompt and agy opens it with `view_file` (verified on 1.2.16, fresh and with
  `--conversation`). Each image costs one tool call.
- **Slash commands are skills only.** `agy -p /skills --output-format json` is answered by
  the CLI itself (no model turn, no conversation left behind) and lists every skill agy would
  load in the folder: built-in, `~/.gemini/config/skills`, plugins and `.agents/skills`
  (`disable-slash-command` skills are already left out). It runs only on agy 1.1.11 or newer
  (read from `agy --version`): an older agy sends `/skills` to the model as a prompt. `src/main/agents/antigravity-skills.ts`
  runs it, locally or over SSH, cached per folder for 5 minutes; the list is asked for
  again (and replaced whole) whenever the agent is selected, so an added skill shows up. agy expands `/<skill> args` itself only when
  the message starts with it, and a tab's first turn starts with Maestro's embedded system
  prompt, so each skill expands to its slash text plus `Use the skill at "<SKILL.md path>".`
  (the Codex shape): resumed turns keep native loading, and a first turn still names the file
  (a `disable-model-invocation` skill came back empty once without it, never with it). A
  skill whose path contains `$ARGUMENTS` expands to the slash text alone, since argument
  expansion would rewrite the path; it loads natively on resumed turns only. The
  TUI's own commands are not offered: print mode refuses `/clear` and `/skills` over
  `--input-format stream-json`, and sends `/compact` to the model as text.
- **Batch runs pass `--dangerously-skip-permissions`.** Without it, headless mode soft-denies
  shell commands and file edits (reported as `denied_actions`), and the turn ends without the
  work. Read-only spawns drop it and rely on the deny list instead.

**Documentation Sources:**

- [Antigravity CLI overview](https://antigravity.google/docs/cli/overview)
- [Headless mode](https://antigravity.google/docs/cli/headless)
- [Installation & auth](https://antigravity.google/docs/cli/install)
- [Settings schema](https://antigravity.google/schemas/v1/settings.json) (`permissions`, `toolPermission`, `agentMode`)
- [MCP](https://antigravity.google/docs/mcp)
