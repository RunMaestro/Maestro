/**
 * Agents Module
 *
 * This module consolidates all agent-related functionality:
 * - Agent detection and configuration
 * - Agent definitions and types
 * - Agent capabilities
 * - Session storage interface
 * - Binary path probing
 *
 * Usage:
 * ```typescript
 * import { AgentDetector, AGENT_DEFINITIONS, getAgentCapabilities } from './agents';
 * ```
 */

// ============ Capabilities ============
export {
	type AgentCapabilities,
	DEFAULT_CAPABILITIES,
	AGENT_CAPABILITIES,
	getAgentCapabilities,
	hasCapability,
} from './capabilities';

// ============ Definitions ============
export {
	type AgentConfigOption,
	type AgentConfig,
	type AgentDefinition,
	AGENT_DEFINITIONS,
	getAgentDefinition,
	getAgentIds,
	getVisibleAgentDefinitions,
} from './definitions';

// ============ Detector ============
export { AgentDetector } from './detector';

// ============ Path Prober ============
export {
	type BinaryDetectionResult,
	type BinaryLookupAttempt,
	getExpandedEnv,
	checkCustomPath,
	probeWindowsPaths,
	probeWindowsPathsAll,
	probeUnixPaths,
	probeUnixPathsAll,
	checkBinaryExists,
	findAllBinaryPaths,
} from './path-prober';

// ============ OpenCode Config ============
export {
	type OpenCodeConfig,
	type OpenCodeProvider,
	type OpenCodeModelEntry,
	getOpenCodeConfigPaths,
	getOpenCodeCommandDirs,
	parseOpenCodeConfig,
	stripJsonc,
	withOpenCodeJsoncVariants,
	extractModelsFromConfig,
	discoverModelsFromLocalConfigs,
} from './opencode-config';

// ============ Codex Config ============
export {
	type CodexMarkdownDoc,
	getCodexHome,
	getCodexSkillDirs,
	getCodexPromptDirs,
	parseCodexMarkdownDoc,
} from './codex-config';

// ============ Session Storage ============
export {
	type AgentSessionOrigin,
	type SessionMessage,
	type AgentSessionInfo,
	type PaginatedSessionsResult,
	type SessionMessagesResult,
	type SessionSearchResult,
	type SessionSearchMode,
	type SessionListOptions,
	type SessionReadOptions,
	type SessionOriginInfo,
	type AgentSessionStorage,
	type DeleteMessagePairResult,
	MESSAGE_NOT_IN_TRANSCRIPT,
	type SessionStorageAgent,
	registerSessionStorage,
	registerAgentSessionStorage,
	getSessionStorage,
	hasSessionStorage,
	getAllSessionStorages,
	clearStorageRegistry,
} from './session-storage';
