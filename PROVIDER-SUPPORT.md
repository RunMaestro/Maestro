# Adding Agent Support

This guide explains how to add support for a new AI coding agent (provider) in Maestro. It covers the architecture, required implementations, and step-by-step instructions.

## Multi-Provider Architecture Status

Every provider plugs into the same parts. For the providers and their status, see the [Supported Agents table](CLAUDE-AGENTS.md#supported-agents).

| Component           | Source of truth                                                                                            | What it does                                                  |
| ------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Provider ids        | `AGENT_IDS` in `src/shared/agentIds.ts`                                                                    | The closed list of ids every other table is keyed by          |
| Definitions         | `AGENT_DEFINITIONS` in `src/shared/maestro-lib/providers/definitions.ts`                                   | Binary, arguments, and argument builders                      |
| Capabilities        | `AgentCapabilities` in `src/shared/types.ts`; values in `src/shared/maestro-lib/providers/capabilities.ts` | What the UI offers and which delivery paths a turn may use    |
| Output parsers      | `src/shared/maestro-lib/parsers/`                                                                          | Provider output to `ParsedEvent`                              |
| Session storage     | `src/main/storage/`                                                                                        | Reading past conversations (`window.maestro.agentSessions.*`) |
| Error patterns      | `src/shared/agentErrorPatterns.ts`                                                                         | Provider errors to `AgentError` types and recovery            |
| Generic identifiers | `agentSessionId` on a tab                                                                                  | The provider's own session id, whatever the provider calls it |

Several files under `src/main/agents/` and `src/main/parsers/` only re-export the shared module of the same name. Import from either; edit the shared one.

For native steering, approval propagation, and interaction ownership, see [Native Harness Control](docs/agent-guides/NATIVE-HARNESS-CONTROL.md). ACP catalog membership alone is not a support or steering claim.

### Adding a New Agent

To add support for a new agent, follow this checklist. The agent completeness test (`agent-completeness.test.ts`) will fail CI if any required step is missed.

#### Required Steps

1. **Add agent ID** to `src/shared/agentIds.ts` → `AGENT_IDS` tuple
2. **Add agent definition** to `src/shared/maestro-lib/providers/definitions.ts` → `AGENT_DEFINITIONS` array
3. **Define capabilities** in `src/shared/maestro-lib/providers/capabilities.ts` → `AGENT_CAPABILITIES` record. Decide every field in the [Capability Reference](#capability-reference)
4. **Add display name & beta status** to `src/shared/agentMetadata.ts` - add entry to the internal `AGENT_DISPLAY_NAMES` record and optionally to `BETA_AGENTS` set (both are module-private; use `getAgentDisplayName()` and `isBetaAgent()` to read them)
5. **Add context window default** (if applicable) to `src/shared/agentConstants.ts` → `DEFAULT_CONTEXT_WINDOWS`
6. **Register it in the provider pickers** - add an entry to `AGENT_PICKER_META` in `src/shared/agentMetadata.ts` (description + brand color), or `null` if the agent must never be offered. This is what puts the provider in the New Agent modal, the New Agent Wizard's tile strip, and the Group Chat moderator dropdown, all at once. See [Step 2.6](#step-26-register-the-provider-in-the-pickers)
7. **Add a re-auth command** to `AGENT_LOGIN_COMMANDS` in `src/shared/agentMetadata.ts` (`null` only when the agent carries no credentials of its own)
8. **Draw the tile logo** - add a `case` to `AgentLogo` in `src/renderer/components/Wizard/screens/AgentSelectionScreen/components/AgentLogo.tsx`, and a glyph to `AGENT_ICONS` in `src/renderer/constants/agentIcons.ts`
9. **If you add a capability flag**, add it to `AgentCapabilities` and `DEFAULT_CAPABILITIES` in `src/shared/types.ts`, then add its row to the [Capability Reference](#capability-reference). The renderer imports that type, so there is no copy to sync

#### Conditional Steps (based on capabilities)

10. **If `supportsJsonOutput: true`**: Create output parser at `src/shared/maestro-lib/parsers/{agent}-output-parser.ts`, register it in `initializeOutputParsers()` in `src/shared/maestro-lib/parsers/index.ts`
11. **If output parser exists**: Add error patterns to `src/shared/agentErrorPatterns.ts`
12. **If `supportsSessionStorage: true`**: Create session storage extending `BaseSessionStorage` at `src/main/storage/{agent}-session-storage.ts`, register in `src/main/storage/index.ts`
13. **If `supportsAdditionalDirectories: true`**: Add `additionalDirArgs` to the agent's definition in `src/shared/maestro-lib/providers/definitions.ts` - see [Step 3.5](#step-35-additional-directories)
14. **If the agent needs binary probing beyond `$PATH`**: Add install locations to `src/shared/maestro-lib/launch/path-prober.ts` (both the Windows and the POSIX tables)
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
| **Provider**         | The underlying AI service (Claude Code, OpenCode, Codex, Grok CLI)           |
| **Provider Session** | A conversation session managed by the provider (e.g., Claude's `session_id`) |
| **Tab**              | A Maestro UI tab that maps 1:1 to a Provider Session                         |

**Hierarchy:** `Maestro Agent → Provider → Provider Sessions → Tabs`

---

## Architecture Overview

Maestro uses a pluggable architecture for AI agents. Each agent integrates through:

1. **Agent Definition** (`src/shared/maestro-lib/providers/definitions.ts`) - CLI binary, arguments, detection
2. **Capabilities** (`src/shared/maestro-lib/providers/capabilities.ts`) - What the UI offers and which delivery paths a turn may use
3. **Output Parser** (`src/shared/maestro-lib/parsers/`) - Translates agent JSON to Maestro events
4. **Session Storage** (`src/main/storage/`) - Optional browsing of past sessions
5. **Error Patterns** (`src/shared/agentErrorPatterns.ts`) - Error detection and recovery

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

### Capability Reference

The type and its safe defaults are `AgentCapabilities` and `DEFAULT_CAPABILITIES` in [`src/shared/types.ts`](src/shared/types.ts). Read the field comments there; this document does not copy the interface. The value for each provider is in `AGENT_CAPABILITIES` in [`src/shared/maestro-lib/providers/capabilities.ts`](src/shared/maestro-lib/providers/capabilities.ts), and `src/main/agents/capabilities.ts` only re-exports that file.

"Read by" names the production files that act on the field. A field marked **Nothing today** is declared and tested but no feature reads it: record the truth, and do not rely on it to turn anything on or off.

| Field                            | Type                                   | What it turns on                                                                                                                                                                                                          | Read by                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | When it is wrong                                                                                                                                                                                                                                                      |
| -------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supportsResume`                 | boolean                                | The handoff note a goal-driven Auto Run writes by resuming each iteration, and resumed turns through `planSessionTurn()`. An ordinary tab does not ask: it resumes whenever the definition has `resumeArgs`               | `src/renderer/hooks/batch/internal/useGoalRunner.ts`, `src/shared/maestro-lib/autorun/run-goal.ts`, `src/shared/maestro-lib/run/session.ts`                                                                                                                                                                                                                                                                                                                                                     | True without a working resume: the note is written by a session with no context. False: goal iterations hand nothing forward, and maestro-lib refuses the turn with `no-resume`                                                                                       |
| `supportsReadOnlyMode`           | boolean                                | The whole permission control in the composer, Read-Only on a duplicated or merged agent, and the feedback interview                                                                                                       | `src/renderer/components/ChatComposer/capabilities.ts`, `src/renderer/hooks/session/useSessionCrud.ts`, `src/renderer/hooks/agent/useMergeSession.ts`, `src/shared/feedbackAccounts.ts`                                                                                                                                                                                                                                                                                                         | True without enforcement: the user picks Read-Only and the agent can still write. This flag only offers the mode; `readOnlyArgs` and `readOnlyCliEnforced` in the definition enforce it. False: the permission control disappears, Standard included                  |
| `supportsStandardPermissionMode` | boolean, optional                      | Standard (ask first) in the composer, the Studio first run, and duplicated or merged agents. Every surface but duplication also asks `hasStandardApprovalChannel()` whether this agent's transport can carry the question | `src/renderer/components/InputArea/InputArea.tsx`, `src/renderer/components/StudioFirstRun.tsx`, `src/renderer/hooks/session/useSessionCrud.ts`, `src/renderer/hooks/agent/useMergeSession.ts`                                                                                                                                                                                                                                                                                                  | True without a live approval relay: a tool call waits for an answer nobody can give, or is denied. False or unset: only Full Access and Read-Only are offered                                                                                                         |
| `supportsJsonOutput`             | boolean                                | The feedback interview. The completeness test also requires a registered parser when it is true. Parsing itself does not ask: any provider with a registered parser is parsed                                             | `src/shared/feedbackAccounts.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                | True with no parser: CI fails. False on a JSON provider: CI stops requiring the parser and error patterns, and raw JSON can reach the chat unnoticed                                                                                                                  |
| `supportsSessionId`              | boolean                                | The session id pill in the header                                                                                                                                                                                         | `src/renderer/components/MainPanel/MainPanelHeader.tsx`                                                                                                                                                                                                                                                                                                                                                                                                                                         | False: no pill, although resume still works. True with no id: nothing, because the pill also needs an id on the tab                                                                                                                                                   |
| `supportsImageInput`             | boolean                                | Attaching images in a new conversation (composer, prompt composer, wizard), images to a group chat moderator, and images in runtime and CLI turns                                                                         | `src/renderer/components/ChatComposer/capabilities.ts`, `src/renderer/App.tsx`, `src/renderer/components/Wizard/screens/ConversationScreen/hooks/useConversationAttachments.ts`, `src/shared/maestro-lib/providers/capabilities.ts`, `src/shared/maestro-lib/turns/run-agent-turn.ts`, `src/shared/maestro-lib/runtime/turns.ts`, `src/shared/maestro-lib/groupchat/image-gate.ts`, `src/cli/services/agent-spawner.ts`                                                                         | True without `imageArgs`, `imagePromptBuilder` or `supportsStreamJsonInput`: the images are accepted and never reach the provider. False: attach is hidden and sends with images are refused. An unknown provider id is allowed, not refused (`agentCanReadImages()`) |
| `supportsImageInputOnResume`     | boolean                                | Attaching images once the tab has a provider session                                                                                                                                                                      | `src/renderer/components/ChatComposer/capabilities.ts`, `src/renderer/App.tsx`                                                                                                                                                                                                                                                                                                                                                                                                                  | True when resume rejects images: the first message works and every later image is lost or fails the turn. False: attach disappears after the first turn                                                                                                               |
| `supportsSlashCommands`          | boolean                                | The provider's own commands in slash autocomplete. Maestro and custom commands always show. Grok is exempt and uses its own discovery                                                                                     | `src/renderer/App.tsx`, `src/renderer/slashCommands.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                         | True when the mode Maestro runs does not expand commands: the text goes to the model as prose. False: discovered commands never show                                                                                                                                  |
| `supportsSessionStorage`         | boolean                                | The Agent Sessions browser (header, palette, shortcut, Studio menu), and dropping the logs of a closed tab from the closed-tab store                                                                                      | `src/renderer/components/MainPanel/MainPanelHeader.tsx`, `src/renderer/components/MainPanel/MainPanel.tsx`, `src/renderer/components/QuickActionsModal/commands/featureCommands.ts`, `src/renderer/hooks/keyboard/useMainKeyboardHandler.ts`, `src/renderer/hooks/session/useStudioSessionTools.ts`, `src/shared/closedTabHistory.ts`                                                                                                                                                           | **Loses data when wrongly true:** a closed tab drops its logs because the transcript is expected to be readable, so it reopens empty. CI requires a registered storage when it is true. False: the browser is unreachable                                             |
| `supportsCostTracking`           | boolean                                | The cost pill in the header                                                                                                                                                                                               | `src/renderer/components/MainPanel/MainPanelHeader.tsx`                                                                                                                                                                                                                                                                                                                                                                                                                                         | False: a reported cost is not shown in the header. True with no cost: nothing, because the pill also needs a cost above zero                                                                                                                                          |
| `supportsUsageStats`             | boolean                                | The context window widget, desktop and phone                                                                                                                                                                              | `src/renderer/components/MainPanel/MainPanelHeader.tsx`                                                                                                                                                                                                                                                                                                                                                                                                                                         | False: no context gauge. True with no usage: a gauge that stays empty                                                                                                                                                                                                 |
| `supportsBatchMode`              | boolean                                | Whether Maestro may run a turn at all: composer sends, remote and dispatched prompts, runtime and CLI turns, the Symphony agent picker, and the feedback interview                                                        | `src/renderer/hooks/input/useInputProcessing.ts`, `src/renderer/hooks/remote/useRemoteHandlers.ts`, `src/shared/maestro-lib/turns/assemble.ts`, `src/shared/maestro-lib/run/session.ts`, `src/renderer/components/AgentCreationDialog.tsx`, `src/shared/feedbackAccounts.ts`                                                                                                                                                                                                                    | False on a real provider: messages are not spawned as turns, and a dispatched prompt is refused with `not-a-batch-mode-agent`                                                                                                                                         |
| `requiresPromptToStart`          | boolean                                | **Nothing today.** Records that the CLI cannot start without a prompt                                                                                                                                                     | No production code                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | No effect in the app. Set it truthfully; do not expect it to gate a spawn                                                                                                                                                                                             |
| `supportsStreaming`              | boolean                                | **Nothing today.** Records that output arrives while the turn runs. What streams is decided by the parser and `partialTextRoute()`                                                                                        | No production code                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | No effect in the app                                                                                                                                                                                                                                                  |
| `supportsResultMessages`         | boolean                                | **Nothing today.** Records that the provider marks its final message. The `result` event the parser emits is what the app acts on                                                                                         | No production code                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | No effect in the app                                                                                                                                                                                                                                                  |
| `supportsModelSelection`         | boolean                                | Model discovery, and the model field in every agent settings panel                                                                                                                                                        | `src/main/agents/detector.ts`, `src/renderer/components/shared/AgentConfigPanel.tsx`, `src/renderer/components/NewInstanceModal/NewInstanceModal.tsx`, `src/renderer/components/NewInstanceModal/EditAgentModal.tsx`, `src/renderer/components/NewInstanceModal/AgentPickerGrid.tsx`, `src/renderer/components/AgentCreationDialog.tsx`, `src/renderer/components/Wizard/screens/AgentSelectionScreen/hooks/useAgentConfigurationPanel.ts`, `src/renderer/hooks/agent/useAgentConfiguration.ts` | True without `modelArgs`: the user picks a model and the CLI runs its default. False: the field is disabled and discovery returns an empty list                                                                                                                       |
| `supportsStreamJsonInput`        | boolean                                | Images as one stream-json message on stdin (`--input-format stream-json`), local and SSH. Also the stdin format of SSH tab naming and of group chat turns on Windows                                                      | `src/shared/maestro-lib/launch/image-delivery.ts`, `src/shared/maestro-lib/launch/prompt-delivery.ts`, `src/shared/maestro-lib/run/pipe-spawn.ts`, `src/shared/maestro-lib/groupchat/windows-spawn.ts`, `src/main/process-manager/spawners/ChildProcessSpawner.ts`, `src/main/ipc/handlers/process/wrap-spawn-for-ssh.ts`, `src/main/ipc/handlers/tabNaming.ts`                                                                                                                                 | True on a CLI without the flag: the turn fails on an unknown argument, or the model reads raw JSON as its prompt. False: images go through temp files, which needs `imageArgs` or `imagePromptBuilder`                                                                |
| `supportsPromptViaStdin`         | boolean                                | Sending the prompt on stdin: every prompt on a Windows host, prompts too long for the command line on any host, and every prompt of a provider with `keepPromptOffArgv`                                                   | `src/shared/maestro-lib/launch/prompt-delivery.ts`, `src/shared/maestro-lib/groupchat/windows-spawn.ts`, `src/main/ipc/handlers/tabNaming.ts`                                                                                                                                                                                                                                                                                                                                                   | True on a CLI that ignores stdin: it starts with no prompt and can exit 0 without calling the model. False: long prompts meet the argv limit unless the definition has `promptFileArgs`                                                                               |
| `supportsThinkingDisplay`        | boolean                                | The Thinking toggle in the composer and prompt composer, and the reasoning option of chain of thought export                                                                                                              | `src/renderer/components/MainPanel/MainPanelContent.tsx`, `src/renderer/App.tsx`, `src/renderer/components/NewInstanceModal/EditAgentModal.tsx`                                                                                                                                                                                                                                                                                                                                                 | True with no reasoning events: a toggle that shows nothing. False: reasoning the parser emits cannot be turned on                                                                                                                                                     |
| `supportsContextMerge`           | boolean                                | "Context: Merge Into" and "Context: Send to Agent" in the command palette, for the active agent. The tab menu shows both without asking                                                                                   | `src/renderer/components/QuickActionsModal/commands/featureCommands.ts`                                                                                                                                                                                                                                                                                                                                                                                                                         | False: the two palette commands are missing while the tab menu still offers them. It does not filter the list of target agents                                                                                                                                        |
| `supportsContextExport`          | boolean                                | **Nothing today.** Records that a conversation can be taken out of this provider                                                                                                                                          | No production code                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | No effect in the app                                                                                                                                                                                                                                                  |
| `supportsWizard`                 | boolean                                | The inline wizard. The New Agent Wizard does not ask: its tiles come from `AGENT_PICKER_META`                                                                                                                             | `src/renderer/hooks/batch/inlineWizard/conversationActions.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                  | True without reliable structured replies: the wizard stalls on answers it cannot parse. False: `/wizard` reports that this agent type is not supported                                                                                                                |
| `supportsGroupChatModeration`    | boolean                                | Choosing the provider as a group chat moderator, in the modal, in storage and in the CLI                                                                                                                                  | `src/renderer/components/GroupChatModal.tsx`, `src/shared/maestro-lib/groupchat/storage.ts`, `src/cli/commands/group-chat.ts`                                                                                                                                                                                                                                                                                                                                                                   | True without a working moderator turn: the room is created and no reply is routed. False: the provider is listed as "cannot moderate" and creation is refused. It can still take part                                                                                 |
| `usesJsonLineOutput`             | boolean                                | The CLI spawner (`maestro-cli send`, playbooks, goal runs) when it runs the provider's own CLI. Claude Code has its own path, and an agent on native control branches off before this check                               | `src/cli/services/agent-spawner.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                             | False: the CLI refuses the provider with "Unsupported agent type for batch mode", although the desktop runs it                                                                                                                                                        |
| `usesCombinedContextWindow`      | boolean                                | **Nothing directly.** The gauge and usage totals read `COMBINED_CONTEXT_AGENTS` in `src/shared/agentConstants.ts`. The completeness test fails when the two disagree, so change both                                      | No production code                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | With the set also wrong: cached input is counted twice (missing) or left out (added by mistake), and the context gauge is wrong                                                                                                                                       |
| `supportsAppendSystemPrompt`     | boolean                                | How Maestro's system prompt is delivered: `--append-system-prompt-file` (inline over SSH) on every turn, or embedded in the first prompt only. Chain of thought export also uses it to find an embedded prompt            | `src/shared/maestro-lib/launch/prompt-delivery.ts`, `src/shared/maestro-lib/turns/assemble.ts`, `src/shared/maestro-lib/runtime/background-turns.ts`, `src/main/ipc/handlers/process/handle-spawn.ts`, `src/main/group-chat/spawnGroupChatAgent.ts`, `src/main/cue/cue-spawn-builder.ts`, `src/cli/services/agent-spawner.ts`, `src/main/cot-export/turn-assembler.ts`                                                                                                                          | True on a CLI without the flag: every turn with a system prompt fails on an unknown argument. False on a CLI that has it: the prompt lands in the user's transcript, and changes to it never reach a resumed session                                                  |
| `supportsProjectMemory`          | boolean                                | The Memory Viewer (header, palette, shortcut, Studio menu). In the main panel, an agent with a project knowledge directory gets it whatever this says                                                                     | `src/renderer/components/MainPanel/MainPanelHeader.tsx`, `src/renderer/components/MainPanel/MainPanel.tsx`, `src/renderer/components/QuickActionsModal/commands/featureCommands.ts`, `src/renderer/hooks/keyboard/useMainKeyboardHandler.ts`, `src/renderer/hooks/session/useStudioSessionTools.ts`, `src/renderer/hooks/agent/useAgentCapabilities.ts`                                                                                                                                         | True without a layout in `src/main/memory-manager.ts`: a viewer with nothing to read. False: the store exists on disk and the user cannot reach it                                                                                                                    |
| `supportsAdditionalDirectories`  | boolean                                | The copy that says grants are enforced by the provider. The flags themselves come from `additionalDirArgs`; the completeness test requires the two to agree. See [Step 3.5](#step-35-additional-directories)              | `src/renderer/components/NewInstanceModal/NewInstanceModal.tsx`, `src/renderer/components/NewInstanceModal/EditAgentModal.tsx`, `src/renderer/components/Wizard/screens/DirectorySelectionScreen/DirectorySelectionScreen.tsx`                                                                                                                                                                                                                                                                  | True without a real grant flag: the UI promises enforcement that does not exist. False: grants are instructions in the prompt only, and the copy says so                                                                                                              |
| `tokenSpeedMeasurement`          | `'transcript'`, `'stream'` or `'none'` | Timing of model calls from the live stream, and which providers the Token Speed charts say they can measure. See [Step 3.6](#step-36-token-speed)                                                                         | `src/main/process-manager/handlers/StdoutHandler.ts`, `src/main/stats/token-usage/token-usage-accessor.ts`                                                                                                                                                                                                                                                                                                                                                                                      | `'stream'` without `extractCallTiming()`, or `'transcript'` without session storage: CI fails. `'stream'` for a provider whose transcript is also timed: every call is counted twice. `'none'`: no speed data                                                         |
| `imageResumeMode`                | `'prompt-embed'`, optional             | On a resumed turn, naming the image files in the prompt instead of passing `imageArgs`, local and SSH                                                                                                                     | `src/shared/maestro-lib/launch/image-delivery.ts`, `src/main/process-manager/spawners/ChildProcessSpawner.ts`, `src/main/ipc/handlers/process/wrap-spawn-for-ssh.ts`, `src/shared/maestro-lib/launch/ssh-command-builder.ts`                                                                                                                                                                                                                                                                    | Unset when resume rejects the image flag: the resumed turn fails. The local path looks for a literal `resume` argument, so it does nothing for a CLI that resumes with a flag                                                                                         |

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
// In src/shared/maestro-lib/providers/definitions.ts, add to configOptions:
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

Start a new agent from the defaults, which turn everything off:

```typescript
'your-agent': {
	...DEFAULT_CAPABILITIES,
},
```

Turn a capability on only after you implement and verify it. Before you ship, replace the spread with one explicit line per field, as every other provider does, and give each value a comment with the evidence and the CLI version you checked. A field you leave to the spread is a decision nobody made.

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
      (read? write? both?) - see [Additional Directories](#step-35-additional-directories) below

### Step 2: Add Agent Definition

Edit `src/shared/maestro-lib/providers/definitions.ts`:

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

Edit `src/shared/maestro-lib/providers/capabilities.ts` and add an entry to `AGENT_CAPABILITIES`. Start from [all false](#starting-point-all-false), then go through the [Capability Reference](#capability-reference) one row at a time:

```typescript
'your-agent': {
	...DEFAULT_CAPABILITIES,
	supportsBatchMode: true, // your-agent 1.2.3: `run` exits after one turn
	usesJsonLineOutput: true, // your-agent 1.2.3: `--format json` prints JSONL
	supportsJsonOutput: true, // parser registered, see Step 4
	// ... one line per field, each with its evidence
},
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
// src/shared/maestro-lib/providers/definitions.ts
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
| `antigravity`   | `--add-dir <path>` (repeatable)   | Tool access (read+write)  |
| `opencode`      | none (`--dir` only moves the cwd) | Prompt-only               |
| `kilo`          | none (`--dir` only moves the cwd) | Prompt-only               |
| `factory-droid` | unverified                        | Prompt-only               |
| `qwen3-coder`   | unverified                        | Prompt-only               |
| `hermes`        | unverified                        | Prompt-only               |
| `pi`, `omp`     | unverified                        | Prompt-only               |
| `grok`          | none qualified                    | Refused at launch         |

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

| Surface                     | Entry point                                                                         | Responsibility                                                                                                    |
| --------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Node library                | `translation/index.ts`: `planTranslation`, `applyTranslation`, `recoverTranslation` | Portable plan, durable staging/readback, mappings, recovery                                                       |
| Provider adapters           | `translation/adapters.ts`: `createTranslationRegistry`                              | Register `TranslationAdapter` and explicit `TranslationDirection` pairs                                           |
| Desktop host                | `src/main/provider-translation-service.ts`: `ProviderTranslationService.run`        | Resolve effective accounts, native ownership, live processes, scope, private storage, atomic agent mapping commit |
| IPC/preload                 | `agents:translateProvider` / `window.maestro.agents.translateProvider`              | Typed `TranslationRequest` and `TranslationReport`; actions `plan`, `apply`, `status`, `recover`, `rollback`      |
| Renderer and remote callers | `src/renderer/services/providerTranslation.ts`                                      | Preserve local drafts/tabs and defer accepted operations until source turns settle                                |
| CLI                         | `update-agent --provider <id>`                                                      | Same remote service; `--dry-run`, `--migration <action>`, `--json`, repeatable `--translation-resource <path>`    |

`--accept-translation-limitations` accepts the displayed warnings; `--force` is a compatibility alias. Neither bypasses blocking conflicts. Refused, failed, and deferred applies do not report a completed switch. Provider migration is separate from changing the working directory, provider binary, account, or environment.

CLI migration uses the dedicated WebSocket request/result `provider_translation` / `provider_translation_result`, forwarded to the existing migration callback. Older desktops reject that verb; there is no fallback to a legacy destructive `toolType` settings patch. `--migration-plan <id>` carries a reviewed operation ID through apply, status, recovery or rollback, preserving preflight fingerprint checks. Cue invokes the command through an existing shell Command node, with JSON output and nonzero refusal/failure status; see [Starting Translation from Cue](docs/provider-notes.md#starting-translation-from-cue). This switches the active provider and does not claim independent two-agent or non-switching replica synchronization.

The registered versions are **Claude Code 2.1.296/2.1.302 ↔ Codex 0.162.1/0.163.0**, both directions **unverified**. Unknown versions/providers block. Neither `supportsResume` nor `supportsSessionStorage` certifies translation. Registry certification requires native-resume, repeated-round-trip, resource-discovery evidence and covered payload classes; selected unsupported classes keep warnings even for a certified pair. Isolated live QA on 2.1.302/0.163.0 verified conversation recall in both providers and access to carried project resource definitions; execution continuity and repeated incremental synchronization remain uncertified. See the [evidence ledger](Plans/provider-translation-layer.md).

The renderer-safe declarations in `src/shared/maestro-lib/translation/support.ts` are shared by native registration and the Edit Agent provider picker. Destinations with a declared direction from the agent's current provider show `→ Memory + history (preview)` while unverified. This is an adapter discovery hint; preflight still checks the installed versions and actual contents before allowing a switch. Adding a provider requires updating these declarations and registering its native adapter, rather than maintaining a separate UI support list.

To switch, select the destination in Edit Agent, review the automatically read conversion plan and any limitations, then click Save Changes. Saving runs the same migration operation as the CLI. Reading and translation use the shared Spinner with status text; an active source turn shows a waiting status. There is no percentage bar because the migration API does not expose measured completion units. Project memory is carried automatically; additional user-level resources must be selected explicitly.

Minimal adapter registration, using the actual contract (replace `grok` and its schema reader/writer with the provider being integrated):

```typescript
import { TranslationRegistry, type TranslationAdapter } from './src/shared/maestro-lib/translation';

// These provider-specific functions must implement the declared native mapping.
declare const readGrokNative: TranslationAdapter['extract'];
declare const stageGrokNative: TranslationAdapter['stage'];
const grok: TranslationAdapter = {
	provider: 'grok',
	versions: ['documented-schema-version'],
	extract: readGrokNative,
	stage: stageGrokNative,
};
const registry = new TranslationRegistry();
registry.register(grok);
registry.declareDirection({
	source: 'claude-code',
	destination: 'grok',
	sourceVersions: ['2.1.296'],
	destinationVersions: grok.versions,
	verification: 'unverified',
});
// Register the source adapter too before calling planTranslation.
```

`extract` accepts a host-resolved `TranslationIdentity`, tab ID, native session ID and original bytes. It returns ordered `PortableRecord`s, byte/hash artifacts and exact limitations. `stage` receives the destination identity, operation ID, shared RPC connection and `recordIntent`; journal ownership before every native mutation, return fresh native IDs, ownership/readback hashes and original-record lineage. Reuse `assertTranslationTarget` before native writes or history injection to refuse parent symlink escapes from the selected account. Add the adapter and both independently supported directions to `createTranslationRegistry`. The library must not import Electron, main, or renderer code.

#### Native history and identity

- Declare supported provider versions, native formats, account roots, project/worktree identity, and import/export mechanisms. Prefer provider-supported imports to internal database writes.
- Preserve ordered messages and roles, content blocks, attachments, tool call/result linkage, branches, timestamps, compaction boundaries, and source provenance. Flattened History display messages are not a lossless transport.
- Block missing or duplicate tool linkage, results preceding their calls, and invalid tool message roles before staging. Keep parallel calls and their independently ordered results intact; never reorder or replay tools to repair native history.
- Retain original bytes and unknown records in a recoverable archive. Signed or encrypted reasoning is native evidence, not valid foreign reasoning; do not forge signatures or replay tool execution.
- Track native session IDs separately per provider and keep the active resume ID bound to the active provider. Import only intervening records on a return switch, using stable source identity and checkpoints rather than text deduplication.

#### Memory and resource discovery

- Document the memory root, account/config overrides, indexing, evidence links, and how the destination discovers imported knowledge. Copying a memory file does not prove the provider loads it.
- Use three-way memory/resource synchronization. Preserve conflicting edits and deletion tombstones instead of overwriting by timestamp. Scope migration to owned conversations and selected knowledge; do not copy unrelated account data or credentials.
- Share portable instruction and skill bodies where discovery rules permit it. Preserve existing symlinks and relative resources; project instructions must not be loaded twice.
- Translate provider-specific skill/subagent metadata into the destination's supported format. Record unsupported hooks, tool restrictions, runtime dependencies, and model settings; symlinking different definition formats does not provide equivalent behavior.

The current bridge archives project instruction bodies, project memories (including linked topics and subagent memory), skill scripts/assets and custom subagent definitions, plus exact selected user-level resources. Effective `CLAUDE_CONFIG_DIR`/`CODEX_HOME`, settings overrides and Git repository/worktree memory identity are resolved by the host. Account-global generated summaries, credentials, hooks, MCP and account-wide databases are excluded. A shared account-level memory directory requires an explicit resource selection.

Imported knowledge lives under `.maestro/provider-knowledge/<agent-hash>/<operation-id>/`; its discovery index is bound on every shared launch, including native resume, through `MAESTRO_TRANSLATION_KNOWLEDGE`. Claude also receives per-launch `--settings` for the managed memory directory. The existing Memory Viewer resolves the stored agent binding and remains unavailable for an unbridged unsupported provider. Discovery bindings are implemented; actual recall remains unverified.

Single project instructions share an existing body through a relative alias when safe. When both project entry points exist, each retains its authored filename and the launch binding names both project paths, preserving relative references and asking the provider not to reload instructions already discovered. Distinct bodies carry an `instruction-semantics-unverified` warning through the existing limitation review gate: byte reconciliation cannot prove that natural-language rules agree or assign precedence. A different body at the same destination path still blocks without overwriting it. Portable skills use `.agents/skills` for Codex or `.claude/skills` for Claude. Supported subagents become `.codex/agents/*.toml` or `.claude/agents/*.md`; YAML/TOML are parsed, not split with regex. Preserve original metadata and bytes; unsupported execution/model/tool/memory/hook settings prevent native installation of that definition and its skill assets. Owner execute bits are retained for scripts. Symlink directory contents require explicit selection, and target escapes/conflicts block.

#### Switching, recovery, and certification

Nested file links outside the project or selected resource subtree retain link evidence with a limitation; their unselected bodies are not imported. Explicit user-resource selections must resolve inside the approved resource category, so a skill alias cannot import account credentials. Missing explicit resources block rather than silently disappearing from the selected payload.

Native transcript reads and their pre-commit rechecks use `assertTranslationTarget` against the selected source, parked destination or checkpoint account root. Matching bytes do not authorize a link outside that account. Return-trip knowledge directories must remain inside the project; managed resource reads stay inside that directory, and owned native projections stay inside the project. Managed memory links cannot import unselected account knowledge, and collection limitations remain in the return-trip plan.

- Stage all selected tabs/resources, read back the destination, and commit provider/session mappings only after successful migration. `commitTranslationSession` rechecks each tab's native source ID against its staged mapping, including closed tabs and the saved inventory; changed IDs refuse the commit. Already applied destination mappings remain idempotent for lifecycle/IPC delivery. Keep the source active on failure and retain a recoverable operation journal.
- Defer migration commit until active source turns settle. The shared renderer client resumes saved deferrals after reload, retaining the original warning acceptance and verification state. Store complete accepted limitations using `canonicalJson`, including tab, artifact, severity and message; a matching warning code alone does not authorize changed evidence. Legacy code/artifact-only acceptance requires renewed review when warnings remain. Clean plans require no acceptance flag; newly discovered limitations require another review before apply. Preserve final events, queued messages, tab IDs, closed histories, drafts, and file tabs; never delete them to avoid an invalid resume ID.
- Treat support as directional, versioned, and specific to the selected payload. Suppress warnings only for a validated complete conversion; unsupported directions, missing attachments, memory conflicts, capability differences, and context limits require an accurate limitation report.
- Update adapter, sync, recovery, and CLI/UI parity tests with implementation changes. Native resume and repeated round-trip evidence are required before declaring a direction verified; lint or authored tests alone do not certify conversion. Follow the user's authorization for test execution.

The local archive is `app.getPath('userData')/provider-translations`, separate from synced Session data. Journals retain original bytes, backups, hashes, lineage, tombstones, scoped account roots and owned native artifacts. Cross-process agent/project migration locks and source liveness/hash rechecks precede mutation; arbitrary outside provider processes are not locked by Maestro. Claude writes exclusively created linked transcripts. Codex uses `thread/start` plus persisted `thread/inject_items`, refuses tools/approvals, and requires matching rollout readback; it does not write SQLite or fall back to context-free `exec`. The scoped native importer and paginated history reader are reusable utilities; a paginated-only projection without a complete native rollout blocks conversion.

Keep queued messages, drafts, file tabs and closed/snoozed History. Queued source-provider model/effort captures remain stored but destination defaults apply to those messages, since model names are not portable. Native source IDs are parked using the existing `providerSessions` invariant. Original History IDs, including those attached to open tabs, follow the new native mappings on later hops. An entry with unresolved native ownership remains recorded and refuses resume under the wrong provider. Recovery can finalize an already staged/committed operation without replaying an uncertain RPC. Rollback before commit restores only unchanged owned files/backups; Codex threads/indexes remain for inspection. Committed operations and later native work cannot be deleted by rollback. Use a new reverse migration to switch back.

Journals persist `destinationObserved` hashes during staged readback, before mapping commit. Recovery uses this saved baseline instead of treating later native edits or turns as already synchronized; an already committed journal missing that baseline requires inspection. An unfinished or failed operation must be recovered or rolled back before a new plan/apply. The library also guards direct apply retries: a committed journal returns its saved result without native writes, while any other non-planned journal or existing mapping/write requires recovery or rollback without replacing its evidence. Status/recovery default to the persisted agent operation ID. An explicit `planId` may inspect historical journals with status; recovery/rollback cannot replace a different current operation. A committed journal remains ineligible for rollback after later switches replace its active ID.

The Codex import channel uses `buildAgentEnvironment` with destination provider defaults, global settings and destination environment overrides, then pins the planned `CODEX_HOME`. It must use the same configured credentials and launch environment as the destination provider, without carrying source-specific session overrides into the import. The host opens it for a ready plan with no limitations or explicitly accepted warnings; blocked, deferred, no-op and unaccepted-warning plans do not start the channel. A certified complete plan does not require an acceptance flag.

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

Agents may emit **intermediary messages** (streaming, tool calls) and **result messages** (final response). The parser decides which is which through the event `type` it returns: see [ParsedEvent Types](#parsedevent-types). Record whether the provider marks its final message in `supportsResultMessages`, but no display code reads that flag.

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
[Antigravity CLI](#antigravity-cli--implemented-verified-against-agy-1516) below for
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
