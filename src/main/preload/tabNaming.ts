/**
 * Preload API for automatic tab naming
 *
 * Provides the window.maestro.tabNaming namespace for:
 * - Generating descriptive tab names from user's first message
 */

import { ipcRenderer } from 'electron';
import type {
	AgentWorkspaceSuggestionRequest,
	AgentWorkspaceSuggestionResult,
	ExistingWorkspaceMatchRequest,
} from '../../shared/quickAgentDefaults';

/**
 * Configuration for tab name generation request
 */
export interface TabNamingConfig {
	/** The user's first message to analyze */
	userMessage: string;
	/** The Maestro agent asking, for the hosted-launch check (`checkHostedAgentLaunch`). */
	ownerAgentId?: string;
	/** The agent type to use (e.g., 'claude-code') */
	agentType: string;
	/** Working directory for the session */
	cwd: string;
	/** The agent the tab belongs to; scopes the Local Models "unavailable" notice. */
	sessionId?: string;
	/** Optional SSH remote configuration */
	sessionSshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	/** Session-level custom env vars, forwarded so naming inherits the same provider auth as the chat. */
	sessionCustomEnvVars?: Record<string, string>;
	/** The agent's own binary (`Session.customPath`), so naming runs what the chat runs. */
	sessionCustomPath?: string;
	/** The model the chat turns run on, used when the provider has no cheap tier. */
	sessionCustomModel?: string;
	/** The agent's own custom arguments, which go with `sessionCustomModel`. */
	sessionCustomArgs?: string;
	/** Claude token-source selection, forwarded so tab naming honors TUI/Dynamic/API. */
	enableMaestroP?: boolean;
	maestroPMode?: 'interactive' | 'dynamic';
	maestroPPath?: string;
}

/**
 * Tab Naming API exposed to the renderer process
 */
export interface TabNamingApi {
	/**
	 * Generate a descriptive tab name from the user's first message.
	 * This spawns an ephemeral agent session that analyzes the message
	 * and returns a short, relevant tab name.
	 *
	 * @param config - Configuration for the tab naming request
	 * @returns The generated tab name, or null if generation failed
	 */
	generateTabName: (config: TabNamingConfig) => Promise<string | null>;

	/**
	 * Fast local check (<1ms, no AI spawn) for whether the prompt directly names
	 * an existing local project directory.
	 */
	matchExistingWorkspace: (config: ExistingWorkspaceMatchRequest) => Promise<string | null>;

	/**
	 * Ask a fast ephemeral AI turn to choose a concise agent name and either
	 * match an existing local project directory or suggest a clean folder slug
	 * inside the user's base working folder.
	 */
	suggestAgentWorkspace: (
		config: AgentWorkspaceSuggestionRequest
	) => Promise<AgentWorkspaceSuggestionResult>;
}

/**
 * Create the tab naming API for exposure via contextBridge
 */
export function createTabNamingApi(): TabNamingApi {
	return {
		generateTabName: (config: TabNamingConfig) =>
			ipcRenderer.invoke('tabNaming:generateTabName', config),
		matchExistingWorkspace: (config: ExistingWorkspaceMatchRequest) =>
			ipcRenderer.invoke('tabNaming:matchExistingWorkspace', config),
		suggestAgentWorkspace: (config: AgentWorkspaceSuggestionRequest) =>
			ipcRenderer.invoke('tabNaming:suggestAgentWorkspace', config),
	};
}
