/**
 * Session Helper Functions
 *
 * Utilities for creating and managing sessions, particularly for cross-agent
 * context transfers. These helpers encapsulate the logic for:
 * - Creating sessions for different agent types
 * - Building spawn configurations for agents
 * - Handling agent-specific initialization
 */

import type { AdditionalDirectory, Session, ToolType, ProcessConfig } from '../types';
import type { CodexCyberAccessProgram } from '../../shared/codexCyberAccess';
import { createMergedSession } from './tabHelpers';
import { prepareMaestroSystemPrompt } from './spawnHelpers';
import { logger } from './logger';
import { sharesHistoryInProject } from '../../shared/historySharing';
import {
	getSessionExecutionTarget,
	isPairedStationRemoteId,
	isPairedStationSession,
	PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
	type ExecutionTarget,
} from '../../shared/executionTarget';

export {
	getSessionExecutionTarget,
	isPairedStationRemoteId,
	isPairedStationSession,
	PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
	type ExecutionTarget,
};

/**
 * Options for creating a session for a specific agent type.
 * Used when transferring context to a different agent.
 */
export interface CreateSessionForAgentOptions {
	/** Target agent type (e.g., 'claude-code', 'opencode', 'codex') */
	agentType: ToolType;
	/** Project root directory for the new session */
	projectRoot: string;
	/** Display name for the session */
	name: string;
	/** Initial context to send to the agent (groomed context from transfer) */
	initialContext: string;
	/** Optional group ID to assign the session to */
	groupId?: string;
	/** Whether to save completions to history (default: true) */
	saveToHistory?: boolean;
}

/**
 * Result of creating a session for an agent.
 */
export interface CreateSessionForAgentResult {
	/** The newly created session */
	session: Session;
	/** The ID of the active tab in the new session */
	tabId: string;
	/** Spawn configuration for initializing the agent */
	spawnConfig: ProcessConfig;
}

/**
 * Options for building spawn configuration.
 */
export interface BuildSpawnConfigOptions {
	/** Session ID for the spawn */
	sessionId: string;
	/** Agent type */
	toolType: ToolType;
	/** Working directory */
	cwd: string;
	/** Initial prompt to send to the agent */
	prompt?: string;
	/** Agent session ID for resume (optional) */
	agentSessionId?: string;
	/** Whether to spawn in read-only/plan mode */
	readOnlyMode?: boolean;
	/** Model ID for agents that support model selection */
	modelId?: string;
	/** Whether to use YOLO/full-access mode */
	yoloMode?: boolean;
	/** 3-way permission mode ('full' | 'standard' | 'readonly') */
	permissionMode?: 'full' | 'standard' | 'readonly';
	/** Per-session custom path override */
	sessionCustomPath?: string;
	/** Per-session custom args override */
	sessionCustomArgs?: string;
	/** Per-session custom environment variables */
	sessionCustomEnvVars?: Record<string, string>;
	/** Per-session custom model override */
	sessionCustomModel?: string;
	/** Per-session custom effort/reasoning level */
	sessionCustomEffort?: string;
	/** Codex Cyber access program (Daybreak); unset is Off */
	sessionCyberAccessProgram?: CodexCyberAccessProgram;
	/** Per-session custom context window */
	sessionCustomContextWindow?: number;
	/**
	 * Session's Additional Directories. Providers that declare
	 * `supportsAdditionalDirectories` receive these as native grant flags
	 * (e.g. `--add-dir`); every agent also gets them via the system prompt.
	 */
	sessionAdditionalDirectories?: AdditionalDirectory[];
	/** Per-session SSH remote config (takes precedence over agent-level SSH config) */
	sessionSshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	/** Maestro system prompt to append (injected via --append-system-prompt) */
	appendSystemPrompt?: string;
}

/**
 * Build spawn configuration for an agent.
 *
 * This function constructs the ProcessConfig needed to spawn an agent process.
 * It fetches the agent configuration from the main process and builds the
 * appropriate command line arguments.
 *
 * @param options - Configuration options for the spawn
 * @returns ProcessConfig ready to pass to window.maestro.process.spawn()
 *
 * @example
 * const spawnConfig = await buildSpawnConfigForAgent({
 *   sessionId: 'session-123',
 *   toolType: 'claude-code',
 *   cwd: '/path/to/project',
 *   prompt: 'Hello, please continue from this context...',
 *   readOnlyMode: false,
 * });
 *
 * await window.maestro.process.spawn(spawnConfig);
 */
export async function buildSpawnConfigForAgent(
	options: BuildSpawnConfigOptions
): Promise<ProcessConfig | null> {
	const {
		sessionId,
		toolType,
		cwd,
		prompt,
		agentSessionId,
		readOnlyMode,
		modelId,
		yoloMode,
		permissionMode,
		sessionCustomPath,
		sessionCustomArgs,
		sessionCustomEnvVars,
		sessionCustomModel,
		sessionCustomEffort,
		sessionCyberAccessProgram,
		sessionCustomContextWindow,
		sessionAdditionalDirectories,
		sessionSshRemoteConfig,
		appendSystemPrompt,
	} = options;

	// Fetch the agent configuration from main process
	const agentConfig = await window.maestro.agents.get(toolType);

	if (!agentConfig) {
		logger.error(`[sessionHelpers] Agent not found: ${toolType}`);
		return null;
	}

	if (!agentConfig.available) {
		logger.error(`[sessionHelpers] Agent not available: ${toolType}`);
		return null;
	}

	// Use the agent's path (resolved location) or command
	const command = agentConfig.path || agentConfig.command;
	if (!command) {
		throw new Error(`${toolType} agent has no command configured`);
	}

	// Build the spawn config
	// The main process will use the agent's argument builders (resumeArgs, readOnlyArgs, etc.)
	// to construct the final command line arguments
	const spawnConfig: ProcessConfig = {
		sessionId,
		toolType,
		cwd,
		command,
		args: agentConfig.args || [],
		prompt,
		appendSystemPrompt,
		// Generic spawn options - main process builds agent-specific args
		agentSessionId,
		readOnlyMode,
		modelId,
		yoloMode,
		permissionMode,
		// Per-session config overrides
		sessionCustomPath,
		sessionCustomArgs,
		sessionCustomEnvVars,
		sessionCustomModel,
		sessionCustomEffort,
		sessionCyberAccessProgram,
		sessionCustomContextWindow,
		sessionAdditionalDirectories,
		// Per-session SSH remote config (takes precedence over agent-level SSH config)
		sessionSshRemoteConfig,
	};

	return spawnConfig;
}

/**
 * Create a new session configured for a specific agent type.
 *
 * This function creates a complete session structure ready for agent initialization.
 * It handles:
 * 1. Creating the session with appropriate structure
 * 2. Building the spawn configuration for the target agent
 * 3. Setting up the initial context as a system message
 *
 * The caller is responsible for:
 * - Adding the session to app state
 * - Calling window.maestro.process.spawn() with the returned spawnConfig
 * - Handling the agent's output
 *
 * @param options - Configuration for the new session
 * @returns Session, tab ID, and spawn configuration, or null if agent not available
 *
 * @example
 * const result = await createSessionForAgent({
 *   agentType: 'opencode',
 *   projectRoot: '/path/to/project',
 *   name: 'Context Transfer → OpenCode',
 *   initialContext: groomedContextText,
 *   groupId: sourceSession.groupId,
 * });
 *
 * if (result) {
 *   // Add session to state
 *   setSessions(prev => [...prev, result.session]);
 *
 *   // Spawn the agent with the initial context
 *   await window.maestro.process.spawn(result.spawnConfig);
 * }
 */
export async function createSessionForAgent(
	options: CreateSessionForAgentOptions
): Promise<CreateSessionForAgentResult | null> {
	const { agentType, projectRoot, name, initialContext, groupId, saveToHistory = true } = options;

	// Verify the agent is available
	const agentConfig = await window.maestro.agents.get(agentType);

	if (!agentConfig) {
		logger.error(`[sessionHelpers] Agent not found: ${agentType}`);
		return null;
	}

	if (!agentConfig.available) {
		logger.error(`[sessionHelpers] Agent not available: ${agentType}`);
		return null;
	}

	// Create the session structure using the existing helper
	// We pass empty mergedLogs since the context will be sent as a prompt
	const { session, tabId } = createMergedSession({
		name,
		projectRoot,
		toolType: agentType,
		mergedLogs: [], // Context is sent as initial prompt, not as pre-existing logs
		groupId,
		saveToHistory,
	});

	// Prepare Maestro system prompt for new sessions
	const appendSystemPrompt = await prepareMaestroSystemPrompt({ session, activeTabId: tabId });

	// Build the spawn configuration
	const spawnConfig = await buildSpawnConfigForAgent({
		sessionId: session.id,
		toolType: agentType,
		cwd: projectRoot,
		prompt: initialContext,
		appendSystemPrompt,
		// New session - no resume, no read-only mode by default
		readOnlyMode: false,
	});

	if (!spawnConfig) {
		return null;
	}

	return {
		session,
		tabId,
		spawnConfig,
	};
}

/**
 * Check if an agent type supports context transfer (can receive merged context).
 *
 * @param agentType - The agent type to check
 * @returns True if the agent supports receiving transferred context
 */
export async function agentSupportsContextTransfer(agentType: ToolType): Promise<boolean> {
	const capabilities = await window.maestro.agents.getCapabilities(agentType);
	return capabilities?.supportsContextMerge ?? false;
}

/**
 * Get display information for an agent type.
 *
 * @param agentType - The agent type
 * @returns Agent name and availability status
 */
export async function getAgentInfo(agentType: ToolType): Promise<{
	name: string;
	available: boolean;
	capabilities: any;
} | null> {
	const agentConfig = await window.maestro.agents.get(agentType);

	if (!agentConfig) {
		return null;
	}

	return {
		name: agentConfig.name,
		available: agentConfig.available,
		capabilities: agentConfig.capabilities,
	};
}

/**
 * Minimal session shape for SSH remote ID extraction.
 * Used to avoid importing full Session type in places where only SSH info is needed.
 */
export interface SessionSshInfo {
	/** Federation lift pointer (may point to a paired Zero-SSH station) */
	liftedTo?: unknown;
	/** SSH remote ID set after AI agent spawns */
	sshRemoteId?: string;
	/** SSH remote config set before spawn (user configuration) */
	sessionSshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
		syncHistory?: boolean;
		shareHistoryToProjectDir?: boolean;
	};
}

/**
 * Get the effective SSH remote ID from a session.
 *
 * IMPORTANT: This function handles a common pitfall in the codebase.
 * `sshRemoteId` is only populated AFTER the AI agent spawns (via onSshRemote callback).
 * For terminal-only SSH sessions (no AI agent), it remains undefined.
 *
 * Always use this function instead of accessing `session.sshRemoteId` directly
 * to ensure SSH operations work correctly for all session types.
 *
 * @param session - Session object or partial with SSH fields
 * @returns The effective SSH remote ID, or undefined for local sessions (including one whose
 * `sessionSshRemoteConfig` still names a remote while `enabled` is false)
 *
 * @example
 * // WRONG - fails for terminal-only SSH sessions
 * const sshId = session.sshRemoteId;
 *
 * // CORRECT - works for all SSH sessions
 * const sshId = getSessionSshRemoteId(session);
 *
 * // Use for SSH operations
 * await window.maestro.fs.readFile(path, getSessionSshRemoteId(session));
 * await gitService.isRepo(path, getSessionSshRemoteId(session));
 */
export function getSessionSshRemoteId(
	session: SessionSshInfo | null | undefined
): string | undefined {
	// A remote id left on an agent with SSH switched off is stale: that agent runs on this
	// machine, so its file operations must not go to the remote it used to run on.
	// Paired Zero-SSH station sessions have no SSH remote config.
	if (!session || !isSessionRemote(session)) return undefined;
	const id = session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;
	return isPairedStationRemoteId(id) ? undefined : id;
}

/**
 * Check if a session is connected to an SSH remote.
 *
 * This handles the same pitfall as getSessionSshRemoteId - `sshRemoteId` is only
 * set after AI agent spawns, so we also check `sessionSshRemoteConfig.enabled`.
 *
 * @param session - Session object or partial with SSH fields
 * @returns True if the session is an SSH remote session
 *
 * @example
 * // WRONG - fails for terminal-only SSH sessions
 * const isRemote = !!session.sshRemoteId;
 *
 * // CORRECT - works for all SSH sessions
 * const isRemote = isSessionRemote(session);
 */
export function isSessionRemote(session: SessionSshInfo | null | undefined): boolean {
	if (!session) return false;
	if (isPairedStationSession(session)) return false;
	// SSH switched off in the agent's settings wins over the last spawn's `sshRemoteId`, which
	// stays on the record until the next spawn: that agent now runs on this machine.
	if (session.sessionSshRemoteConfig?.enabled === false) return false;
	return !!session.sshRemoteId || !!session.sessionSshRemoteConfig?.enabled;
}

/**
 * Build shared history context for a session, if applicable.
 *
 * Returns the context needed for cross-host history sync when:
 * - The session uses an SSH remote
 * - History sharing is explicitly enabled ({@link sharesHistoryInProject})
 *
 * @param session - Session with SSH remote fields and cwd
 * @returns Shared context object, or undefined if not applicable
 */
export function buildSharedHistoryContext(
	session: (SessionSshInfo & { cwd?: string }) | null | undefined
): { sshRemoteId: string; remoteCwd: string } | undefined {
	if (!session || isPairedStationSession(session)) return undefined;

	const config = session.sessionSshRemoteConfig;
	if (!config?.enabled || !config.remoteId || isPairedStationRemoteId(config.remoteId))
		return undefined;

	// Respect the History sharing toggle (opt-in, defaults to false)
	if (!sharesHistoryInProject(config)) return undefined;

	// The folder the agent works in on the remote: its override when set, as its turns use.
	const remoteCwd = config.workingDirOverride || session.cwd;
	if (!remoteCwd) return undefined;

	return {
		sshRemoteId: config.remoteId,
		remoteCwd,
	};
}

/**
 * Canonical display name for a session: its explicit name, falling back to the
 * last segment of `projectRoot`, then `'Unnamed Session'`.
 */
export function getSessionDisplayName(
	session: Pick<Session, 'name' | 'projectRoot'> | null | undefined
): string {
	return session?.name || session?.projectRoot?.split('/').pop() || 'Unnamed Session';
}

export interface RecordAgentCreatedOptions {
	isWorktree?: boolean;
	projectPath?: string;
}

/**
 * Record an agent creation event in the stats `session_lifecycle` table.
 * Shared across creation paths (wizard, worktree, merge, send-to-agent).
 */
export function recordAgentCreated(
	session: Pick<Session, 'id' | 'toolType' | 'cwd' | 'createdAt' | 'sessionSshRemoteConfig'> & {
		projectRoot?: string;
	},
	opts?: RecordAgentCreatedOptions
): void {
	if (typeof window === 'undefined') return;
	void window.maestro?.stats?.recordSessionCreated?.({
		sessionId: session.id,
		agentType: session.toolType,
		projectPath: opts?.projectPath ?? session.projectRoot ?? session.cwd,
		createdAt: session.createdAt || Date.now(),
		isRemote: Boolean(session.sessionSshRemoteConfig?.enabled),
		isWorktree: opts?.isWorktree ?? false,
	});
}
