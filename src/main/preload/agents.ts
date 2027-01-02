import type {
	TranslationRequest,
	TranslationReport,
} from '../../shared/maestro-lib/translation/types';
/**
 * Preload API for agent management
 *
 * Provides the window.maestro.agents namespace for:
 * - Detecting available agents (Claude Code, Codex, OpenCode, etc.)
 * - Managing agent configurations and custom paths
 * - Getting agent capabilities
 * - Discovering slash commands and models
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import type {
	AgentCapabilities,
	AgentConfig,
	AgentDiscoveryRequest,
	AgentDiscoveryResult,
} from '../../shared/types';
import {
	SNAPSHOT_UPDATED_CHANNEL,
	type AgentCapabilitiesSnapshot,
	type AgentCapabilitiesSnapshotMap,
	type SnapshotUpdatedPayload,
} from '../../shared/agentCapabilities';
import type { CapabilitySubject } from '../../shared/acp/capabilities';
import type { AcpConnectionRequest, AcpConnectionResult } from '../../shared/acp/connection-check';
import type { UsageSnapshot } from '../agents/claude-mode-selector';
import type { GrokCommandDiscoveryResult } from '../agents/grok-skills';
import type { CodexUsageSnapshot } from '../stores/codexUsageStore';
import type { AntigravityUsageSnapshot } from '../../shared/antigravityUsage';
import type {
	CodexResetCreditConsumeResult,
	CodexResetCreditsDetail,
} from '../../shared/codexResetCredits';
import type {
	ClaudeResetGrantConsumeResult,
	ClaudeResetGrantsDetail,
} from '../../shared/claudeResetGrants';
import type { KnownAuthDirs } from '../../shared/authPaths';
import type { KnownEnvVarKeys } from '../../shared/envVarCatalog';
import type { ProviderRefreshDebugInfo } from '../../shared/detectedProviders';
import type { CodexAccountAccess } from '../../shared/codexCyberAccess';
import type {
	CarryProviderSessionRequest,
	CarryProviderSessionResult,
	ProviderAccountIdentity,
} from '../../shared/providerAccountSwitch';
import {
	MODELS_REFRESHED_CHANNEL,
	type ModelsRefreshedPayload,
} from '../../shared/agentModelsRefresh';

// Re-export for consumers that import from preload. `AgentStatus` is
// re-exported only (no local usage in this file); TypeScript's
// `export type {...}` resolves it transitively from the source module
// without needing a separate import. Importing it would trip
// `@typescript-eslint/no-unused-vars` and TS6133.
export type { AgentCapabilities, AgentConfig } from '../../shared/types';
export type {
	AgentCapabilitiesSnapshot,
	AgentCapabilitiesSnapshotMap,
	AgentStatus,
	SnapshotUpdatedPayload,
} from '../../shared/agentCapabilities';
export type { UsageSnapshot } from '../agents/claude-mode-selector';
export type { CodexUsageSnapshot } from '../stores/codexUsageStore';

/**
 * Agent refresh result
 */
export interface AgentRefreshResult {
	agents: AgentConfig[];
	debugInfo: ProviderRefreshDebugInfo | null;
}

/**
 * Creates the agents API object for preload exposure
 */
export function createAgentsApi() {
	function getModels(request: AgentDiscoveryRequest): Promise<AgentDiscoveryResult>;
	function getModels(
		agentId: string,
		forceRefresh?: boolean,
		sshRemoteId?: string
	): Promise<string[]>;
	function getModels(
		request: string | AgentDiscoveryRequest,
		forceRefresh?: boolean,
		sshRemoteId?: string
	): Promise<string[] | AgentDiscoveryResult> {
		return typeof request === 'string'
			? ipcRenderer.invoke('agents:getModels', request, forceRefresh, sshRemoteId)
			: ipcRenderer.invoke('agents:getModels', request);
	}
	function getConfigOptions(
		request: AgentDiscoveryRequest,
		optionKey: string
	): Promise<AgentDiscoveryResult>;
	function getConfigOptions(
		agentId: string,
		optionKey: string,
		forceRefresh?: boolean,
		model?: string
	): Promise<string[]>;
	function getConfigOptions(
		request: string | AgentDiscoveryRequest,
		optionKey: string,
		forceRefresh?: boolean,
		model?: string
	): Promise<string[] | AgentDiscoveryResult> {
		return typeof request === 'string'
			? ipcRenderer.invoke('agents:getConfigOptions', request, optionKey, forceRefresh, model)
			: ipcRenderer.invoke('agents:getConfigOptions', request, optionKey);
	}
	function discoverSlashCommands(
		request: AgentDiscoveryRequest
	): Promise<GrokCommandDiscoveryResult | null>;
	function discoverSlashCommands(
		agentId: string,
		cwd: string,
		customPath?: string,
		sshRemoteId?: string,
		customEnvVars?: Record<string, string>
	): Promise<{ name: string; prompt?: string; description?: string }[] | null>;
	function discoverSlashCommands(
		request: string | AgentDiscoveryRequest,
		cwd?: string,
		customPath?: string,
		sshRemoteId?: string,
		customEnvVars?: Record<string, string>
	): Promise<
		GrokCommandDiscoveryResult | { name: string; prompt?: string; description?: string }[] | null
	> {
		return typeof request === 'string'
			? ipcRenderer.invoke(
					'agents:discoverSlashCommands',
					request,
					cwd,
					customPath,
					sshRemoteId,
					...(customEnvVars === undefined ? [] : [customEnvVars])
				)
			: ipcRenderer.invoke('agents:discoverSlashCommands', request);
	}
	return {
		translateProvider: (request: TranslationRequest): Promise<TranslationReport> =>
			ipcRenderer.invoke('agents:translateProvider', request),
		/**
		 * Detect available agents
		 */
		detect: (sshRemoteId?: string): Promise<AgentConfig[]> =>
			ipcRenderer.invoke('agents:detect', sshRemoteId),

		/**
		 * Refresh agent detection (optionally for a specific agent)
		 */
		refresh: (agentId?: string, sshRemoteId?: string): Promise<AgentRefreshResult> =>
			ipcRenderer.invoke('agents:refresh', agentId, sshRemoteId),

		/**
		 * Get a specific agent's configuration.
		 * When sshRemoteId is provided, detects the agent on the remote host
		 * instead of locally (with a 10s timeout).
		 */
		get: (agentId: string, sshRemoteId?: string): Promise<AgentConfig | null> =>
			ipcRenderer.invoke('agents:get', agentId, sshRemoteId),

		/**
		 * Get an agent's capabilities. Of an agent, pass only the fields `CapabilityAgent`
		 * names; a bare provider id answers with the provider's static capabilities.
		 */
		getCapabilities: (agent: CapabilitySubject): Promise<AgentCapabilities> =>
			ipcRenderer.invoke('agents:getCapabilities', agent),

		/**
		 * Get capabilities for every known agent type in one round trip.
		 * Used to prime the renderer capability cache at startup so background
		 * work (CLI dispatch) is not judged against an empty cache.
		 */
		getAllCapabilities: (): Promise<Record<string, AgentCapabilities>> =>
			ipcRenderer.invoke('agents:getAllCapabilities'),

		/**
		 * Get an agent's full configuration
		 */
		getConfig: (agentId: string): Promise<Record<string, any>> =>
			ipcRenderer.invoke('agents:getConfig', agentId),

		/**
		 * Set an agent's configuration
		 */
		setConfig: (agentId: string, config: Record<string, any>): Promise<boolean> =>
			ipcRenderer.invoke('agents:setConfig', agentId, config),

		/**
		 * Get a specific configuration value for an agent
		 */
		getConfigValue: (agentId: string, key: string): Promise<any> =>
			ipcRenderer.invoke('agents:getConfigValue', agentId, key),

		/**
		 * Set a specific configuration value for an agent
		 */
		setConfigValue: (agentId: string, key: string, value: any): Promise<boolean> =>
			ipcRenderer.invoke('agents:setConfigValue', agentId, key, value),

		/**
		 * Set a custom path for an agent
		 */
		setCustomPath: (agentId: string, customPath: string | null): Promise<boolean> =>
			ipcRenderer.invoke('agents:setCustomPath', agentId, customPath),

		/**
		 * Get the custom path for an agent
		 */
		getCustomPath: (agentId: string): Promise<string | null> =>
			ipcRenderer.invoke('agents:getCustomPath', agentId),

		/**
		 * Get all custom paths for all agents
		 */
		getAllCustomPaths: (): Promise<Record<string, string>> =>
			ipcRenderer.invoke('agents:getAllCustomPaths'),

		/**
		 * Set custom CLI arguments that are appended to all agent invocations
		 */
		setCustomArgs: (agentId: string, customArgs: string | null): Promise<boolean> =>
			ipcRenderer.invoke('agents:setCustomArgs', agentId, customArgs),

		/**
		 * Get custom CLI arguments for an agent
		 */
		getCustomArgs: (agentId: string): Promise<string | null> =>
			ipcRenderer.invoke('agents:getCustomArgs', agentId),

		/**
		 * Get all custom arguments for all agents
		 */
		getAllCustomArgs: (): Promise<Record<string, string>> =>
			ipcRenderer.invoke('agents:getAllCustomArgs'),

		/**
		 * Set custom environment variables that are passed to all agent invocations
		 */
		setCustomEnvVars: (
			agentId: string,
			customEnvVars: Record<string, string> | null
		): Promise<boolean> => ipcRenderer.invoke('agents:setCustomEnvVars', agentId, customEnvVars),

		/**
		 * Get custom environment variables for an agent
		 */
		getCustomEnvVars: (agentId: string): Promise<Record<string, string> | null> =>
			ipcRenderer.invoke('agents:getCustomEnvVars', agentId),

		/**
		 * Get all custom environment variables for all agents
		 */
		getAllCustomEnvVars: (): Promise<Record<string, Record<string, string>>> =>
			ipcRenderer.invoke('agents:getAllCustomEnvVars'),

		/**
		 * Return locally configured Claude and Codex account paths without
		 * enumerating provider directories on disk.
		 */
		getKnownAuthDirs: (): Promise<KnownAuthDirs> => ipcRenderer.invoke('agents:getKnownAuthDirs'),

		/**
		 * Return env-var NAMES the user has already set, per provider and
		 * globally, for the name suggestions in the env-var editors. Values are
		 * deliberately left behind: several of them are credentials.
		 */
		getKnownEnvVarKeys: (): Promise<KnownEnvVarKeys> =>
			ipcRenderer.invoke('agents:getKnownEnvVarKeys'),

		/**
		 * Discover available models for agents that support model selection
		 * (e.g., OpenCode with Ollama)
		 */
		getModels,

		/**
		 * Subscribe to forced model discoveries from ANY surface (Settings, a
		 * picker's refresh button, `maestro-cli models --refresh`). The payload
		 * carries the fresh list. Returns an unsubscribe fn.
		 */
		onModelsRefreshed: (callback: (payload: ModelsRefreshedPayload) => void): (() => void) =>
			subscribeIpc(MODELS_REFRESHED_CHANNEL, callback),

		/**
		 * One Codex account's per-model access data (which models accept Daybreak),
		 * read from the agent's own CODEX_HOME. `null` when unknown (no cache yet,
		 * or an SSH agent).
		 */
		getCodexModelAccess: (options?: {
			customEnvVars?: Record<string, string>;
			sshRemote?: boolean;
		}): Promise<CodexAccountAccess | null> =>
			ipcRenderer.invoke('agents:getCodexModelAccess', options),

		/**
		 * Whether one Codex account is signed in right now (the server is asked with
		 * the token on disk). `null` when it cannot be told, e.g. an SSH agent.
		 */
		checkCodexSignIn: (options?: {
			customEnvVars?: Record<string, string>;
			sshRemote?: boolean;
		}): Promise<Pick<CodexUsageSnapshot, 'authState' | 'email' | 'codexHomeKey'> | null> =>
			ipcRenderer.invoke('agents:checkCodexSignIn', options),

		/**
		 * Discover available values for a dynamic select config option
		 */
		getConfigOptions,

		/**
		 * Discover available slash commands for an agent.
		 * Object requests return Grok's native catalog with origin and route binding,
		 * or null for other providers. Dispatch must revalidate the binding; CLI
		 * subcommands and TUI-only actions are not ordinary chat commands.
		 * Positional calls retain legacy prompts/descriptions (Grok returns null).
		 * Positional customEnvVars selects the Codex profile used by this session.
		 */
		discoverSlashCommands,

		/**
		 * Get the persisted capability snapshot for an agent in a given
		 * environment (local or per-SSH-remote). Returns null when no
		 * snapshot exists yet - callers should fall back to detect().
		 */
		getSnapshot: (
			agentId: string,
			sshRemoteId?: string
		): Promise<AgentCapabilitiesSnapshot | null> =>
			ipcRenderer.invoke('agents:getSnapshot', agentId, sshRemoteId),

		/** Read every persisted snapshot - used to hydrate the renderer at startup. */
		getAllSnapshots: (): Promise<AgentCapabilitiesSnapshotMap> =>
			ipcRenderer.invoke('agents:getAllSnapshots'),

		/**
		 * Clear an agent's snapshot and re-run detection. Resolves with the
		 * post-detection snapshot (or null when nothing was written, e.g.
		 * the terminal agent or an unknown id).
		 */
		reprobe: (agentId: string, sshRemoteId?: string): Promise<AgentCapabilitiesSnapshot | null> =>
			ipcRenderer.invoke('agents:reprobe', agentId, sshRemoteId),

		/**
		 * Subscribe to live snapshot mutations. Returns an unsubscribe fn.
		 * The renderer mirror calls this once at startup and updates state
		 * in place - no polling needed.
		 */
		onSnapshotUpdated: (callback: (payload: SnapshotUpdatedPayload) => void): (() => void) =>
			subscribeIpc(SNAPSHOT_UPDATED_CHANNEL, callback),

		/**
		 * Resolve the auto-detected maestro-p binary path bundled with the app.
		 * Returns null when no bundled script is present (typical for dev builds
		 * without an `npm run build` artifact).
		 */
		getMaestroPDetectedPath: (): Promise<string | null> =>
			ipcRenderer.invoke('agents:getMaestroPDetectedPath'),

		/**
		 * Whether `maestro-p` is on the PATH of an SSH remote (used to disable the
		 * TUI token-source option when the remote can't run it). Returns a fresh
		 * cached result or probes on demand; `null` when it can't be determined.
		 * Pass `force` to bypass the cache and re-probe immediately (Refresh button).
		 */
		getRemoteMaestroPAvailable: (sshRemoteId: string, force?: boolean): Promise<boolean | null> =>
			ipcRenderer.invoke('agents:getRemoteMaestroPAvailable', sshRemoteId, force),

		/**
		 * Whether a command (a name on PATH, or a path) can be found on this machine, or on an
		 * SSH remote when one is given. `null` when it can't be determined.
		 */
		checkCommand: (command: string, sshRemoteId?: string): Promise<boolean | null> =>
			ipcRenderer.invoke('agents:checkCommand', command, sshRemoteId),

		/**
		 * Start an ACP agent with these settings, open an empty session, and tell what it can do.
		 * Sends no prompt. Can take minutes with a slow agent (`ACP_CONNECTION_CHECK_MAX_MS`).
		 */
		checkAcpConnection: (request: AcpConnectionRequest): Promise<AcpConnectionResult> =>
			ipcRenderer.invoke('agents:checkAcpConnection', request),

		/**
		 * Fetch the live Claude plan usage snapshot map keyed by canonical
		 * `CLAUDE_CONFIG_DIR`. Used by the renderer-side claudeUsageStore to
		 * mirror main-process state for the mode badge and Usage Dashboard.
		 */
		getClaudeUsageSnapshots: (): Promise<Record<string, UsageSnapshot>> =>
			ipcRenderer.invoke('agents:getClaudeUsageSnapshots'),

		/**
		 * Discover local Claude account keys that can be sampled for quota status.
		 */
		getClaudeUsageAccountKeys: (): Promise<string[]> =>
			ipcRenderer.invoke('agents:getClaudeUsageAccountKeys'),

		/**
		 * Best-effort epoch-ms estimate of when a paused agent's provider limit
		 * window reopens (Claude only - undefined for other providers). Used by
		 * auto-resume to schedule the next probe; callers treat it as advisory.
		 */
		getLimitResetAt: (agentId: string, claudeConfigDir?: string): Promise<number | undefined> =>
			ipcRenderer.invoke('agents:getLimitResetAt', agentId, claudeConfigDir),

		/**
		 * Fetch sanitized Codex quota snapshots keyed by canonical CODEX_HOME.
		 * Main owns auth.json reads and quota endpoint calls.
		 */
		getCodexUsageSnapshots: (): Promise<Record<string, CodexUsageSnapshot>> =>
			ipcRenderer.invoke('agents:getCodexUsageSnapshots'),

		/**
		 * Discover local CODEX_HOME account keys that can be sampled for quota status.
		 */
		getCodexUsageAccountKeys: (): Promise<string[]> =>
			ipcRenderer.invoke('agents:getCodexUsageAccountKeys'),

		/**
		 * READ: every rate-limit reset credit one Codex account holds.
		 *
		 * The COUNT already rides `getCodexUsageSnapshots()`, so call this only
		 * when a surface renders the list itself - it is one request per account.
		 */
		getCodexResetCredits: (
			codexHome: string
		): Promise<{ ok: boolean; detail?: CodexResetCreditsDetail; error?: string }> =>
			ipcRenderer.invoke('agents:getCodexResetCredits', codexHome),

		/**
		 * WRITE: redeem one reset credit, reopening that account's consumed usage
		 * windows immediately.
		 *
		 * Irreversible and finite. Pass a stable `idempotencyKey` when the caller
		 * may retry, so a retried redemption cannot spend a second credit; omitted,
		 * main mints one for this single attempt. Main re-samples the account's
		 * quota afterwards, so callers should refresh the usage store on success.
		 */
		consumeCodexResetCredit: (
			codexHome: string,
			creditId: string,
			idempotencyKey?: string
		): Promise<CodexResetCreditConsumeResult> =>
			ipcRenderer.invoke('agents:consumeCodexResetCredit', codexHome, creditId, idempotencyKey),

		/**
		 * READ: every usage-limit reset grant one Claude account holds.
		 *
		 * The COUNT rides `getClaudeUsageSnapshots()` when the sample came from
		 * the OAuth endpoint, so call this only when a surface renders the list.
		 */
		getClaudeResetGrants: (
			configDir: string
		): Promise<{ ok: boolean; detail?: ClaudeResetGrantsDetail; error?: string }> =>
			ipcRenderer.invoke('agents:getClaudeResetGrants', configDir),

		/**
		 * WRITE: claim one Claude reset grant, clearing that account's usage limit.
		 *
		 * Irreversible and finite. Pass a stable `idempotencyKey` when the caller
		 * may retry. Main re-samples Claude usage afterwards.
		 */
		consumeClaudeResetGrant: (
			configDir: string,
			grantId: string,
			idempotencyKey?: string
		): Promise<ClaudeResetGrantConsumeResult> =>
			ipcRenderer.invoke('agents:consumeClaudeResetGrant', configDir, grantId, idempotencyKey),

		/**
		 * Trigger a fresh `runStartupUsageSampling()` pass on main so every known
		 * `CLAUDE_CONFIG_DIR` account re-samples `maestro-p --status` and the
		 * snapshot store is rewritten. The dashboard / settings refresh button
		 * calls this and then pulls the updated map back into the renderer
		 * mirror via `claudeUsageStore.refresh()`.
		 */
		refreshClaudeUsageSnapshots: (): Promise<{ refreshed: number }> =>
			ipcRenderer.invoke('claude:usage:refresh-all'),

		/**
		 * Trigger a fresh Codex quota sampling pass on main, then let renderer
		 * stores pull the sanitized snapshot map.
		 */
		refreshCodexUsageSnapshots: (): Promise<{ refreshed: number }> =>
			ipcRenderer.invoke('codex:usage:refresh-all'),

		/**
		 * READ: the plan quota this computer's Antigravity login last reported,
		 * keyed by agy's state directory.
		 */
		getAntigravityUsageSnapshots: (): Promise<Record<string, AntigravityUsageSnapshot>> =>
			ipcRenderer.invoke('agents:getAntigravityUsageSnapshots'),

		/** Run `agy usage` again on main; pull the snapshots afterwards. */
		refreshAntigravityUsageSnapshots: (): Promise<{ refreshed: number }> =>
			ipcRenderer.invoke('antigravity:usage:refresh-all'),

		/**
		 * Every account dir for a provider with who is signed into it, for the
		 * Switch Account modal. Empty for a provider with no account split.
		 */
		getProviderAccounts: (toolType: string): Promise<ProviderAccountIdentity[]> =>
			ipcRenderer.invoke('agents:getProviderAccounts', toolType),

		/** The account dir an agent's spawn runs under, read from the same layers the spawner uses. */
		resolveAccountDir: (input: {
			toolType: string;
			customEnvVars?: Record<string, string>;
			sshRemote?: boolean;
		}): Promise<string | null> => ipcRenderer.invoke('agents:resolveAccountDir', input),

		/**
		 * Make a tab's provider session resumable from the account an agent is
		 * switching to, copying the transcript when the two accounts do not share
		 * a transcript folder.
		 */
		carryProviderSession: (req: CarryProviderSessionRequest): Promise<CarryProviderSessionResult> =>
			ipcRenderer.invoke('agents:carryProviderSession', req),
	};
}

/**
 * TypeScript type for the agents API
 */
export type AgentsApi = ReturnType<typeof createAgentsApi>;
