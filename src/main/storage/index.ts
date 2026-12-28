/**
 * Agent Session Storage Module
 *
 * Exports all session storage implementations and provides
 * initialization for the storage registry.
 */

export { ClaudeSessionStorage, ClaudeSessionOriginsData } from './claude-session-storage';
export { OpenCodeSessionStorage } from './opencode-session-storage';
export { KiloSessionStorage } from './kilo-session-storage';
export { CodexSessionStorage } from './codex-session-storage';
export { FactoryDroidSessionStorage } from './factory-droid-session-storage';
export { CopilotSessionStorage } from './copilot-session-storage';
export { OmpSessionStorage } from './omp-session-storage';
export { GrokSessionStorage } from './grok-session-storage';
export { AntigravitySessionStorage } from './antigravity-session-storage';
export { AcpSessionStorage } from './acp-session-storage';

import Store from 'electron-store';
import { registerAgentSessionStorage, registerSessionStorage } from '../agents';
import { ClaudeSessionStorage, ClaudeSessionOriginsData } from './claude-session-storage';
import { OpenCodeSessionStorage } from './opencode-session-storage';
import { KiloSessionStorage } from './kilo-session-storage';
import { CodexSessionStorage } from './codex-session-storage';
import { FactoryDroidSessionStorage } from './factory-droid-session-storage';
import { CopilotSessionStorage } from './copilot-session-storage';
import { OmpSessionStorage } from './omp-session-storage';
import { GrokSessionStorage } from './grok-session-storage';
import { AntigravitySessionStorage } from './antigravity-session-storage';
import { AcpSessionStorage } from './acp-session-storage';

/**
 * Options for initializing session storages
 */
export interface InitializeSessionStoragesOptions {
	/** The shared store for Claude session origins (names, starred status, etc.) */
	claudeSessionOriginsStore?: Store<ClaudeSessionOriginsData>;
}

/**
 * Initialize all session storage implementations.
 * Call this during application startup to register all storage providers.
 *
 * @param options - Optional configuration including shared stores
 */
export function initializeSessionStorages(options?: InitializeSessionStoragesOptions): void {
	registerSessionStorage(
		new ClaudeSessionStorage(
			options?.claudeSessionOriginsStore ??
				new Store<ClaudeSessionOriginsData>({
					name: 'claude-session-origins',
					defaults: { origins: {} },
				})
		)
	);
	registerSessionStorage(new OpenCodeSessionStorage());
	registerSessionStorage(new KiloSessionStorage());
	registerSessionStorage(new CodexSessionStorage(options?.claudeSessionOriginsStore));
	registerSessionStorage(new FactoryDroidSessionStorage());
	registerSessionStorage(new CopilotSessionStorage());
	registerSessionStorage(new OmpSessionStorage());
	registerSessionStorage(new GrokSessionStorage());
	registerSessionStorage(new AntigravitySessionStorage());
	registerAgentSessionStorage('acp', (agent) => new AcpSessionStorage(agent));
}
