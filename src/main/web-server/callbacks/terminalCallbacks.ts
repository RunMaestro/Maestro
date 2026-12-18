import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import type { StoredSession } from '../../stores/types';
import { logger } from '../../utils/logger';
import { getDefaultShell } from '../../stores/defaults';
import { buildTerminalOwnerEnv } from '../../../shared/agentDelegation';

export function registerTerminalCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getProcessManager' | 'sessionsStore' | 'settingsStore'>
): void {
	const { getProcessManager, sessionsStore, settingsStore } = deps;

	server.registerCallbacks({
		// Write commands to sessions (-ai or -terminal suffix based on session's inputMode)
		writeToSession: (sessionId: string, data: string) => {
			const processManager = getProcessManager();
			if (!processManager) {
				logger.warn('processManager is null for writeToSession', 'WebServer');
				return false;
			}

			const sessions = sessionsStore.get<StoredSession[]>('sessions', []);
			const session = sessions.find((s) => s.id === sessionId);
			if (!session) {
				logger.warn(`Session ${sessionId} not found for writeToSession`, 'WebServer');
				return false;
			}

			const targetSessionId =
				session.inputMode === 'ai' ? `${sessionId}-ai` : `${sessionId}-terminal`;
			logger.debug(`Writing to ${targetSessionId} (inputMode=${session.inputMode})`, 'WebServer');

			const result = processManager.write(targetSessionId, data);
			logger.debug(`Write result: ${result}`, 'WebServer');
			return result;
		},

		// Raw terminal PTY write and resize (for xterm.js in web client)
		writeToTerminal: (sessionId: string, data: string) => {
			const processManager = getProcessManager();
			if (!processManager) {
				logger.warn('processManager is null for writeToTerminal', 'WebServer');
				return false;
			}
			return processManager.write(`${sessionId}-terminal`, data);
		},

		resizeTerminal: (sessionId: string, cols: number, rows: number) => {
			const processManager = getProcessManager();
			if (!processManager) {
				logger.warn('processManager is null for resizeTerminal', 'WebServer');
				return false;
			}
			return processManager.resize(`${sessionId}-terminal`, cols, rows);
		},

		// Ensure the host terminal exists; reconnecting clients attach to its live handle.
		// Uses session ID format {sessionId}-terminal so data-listener broadcasts terminal_data
		spawnTerminalForWeb: async (
			sessionId: string,
			config: { cwd: string; cols?: number; rows?: number }
		) => {
			const processManager = getProcessManager();
			if (!processManager) {
				logger.warn('processManager is null for spawnTerminalForWeb', 'WebServer');
				return { success: false, pid: 0 };
			}
			const terminalSessionId = `${sessionId}-terminal`;
			const customShellPath = settingsStore.get<string>('customShellPath', '');
			const defaultShell = settingsStore.get<string>('defaultShell', getDefaultShell());
			const shell = (customShellPath && customShellPath.trim()) || defaultShell;
			const shellArgs = settingsStore.get<string>('shellArgs', '');
			const shellEnvVars = settingsStore.get<Record<string, string>>('shellEnvVars', {});

			logger.info(`Spawning terminal PTY for web client: ${terminalSessionId}`, 'WebServer', {
				shell,
				cwd: config.cwd,
			});
			return processManager.spawnTerminalTab({
				sessionId: terminalSessionId,
				cwd: config.cwd,
				shell,
				shellArgs,
				shellEnvVars: { ...shellEnvVars, ...buildTerminalOwnerEnv(sessionId) },
				cols: config.cols,
				rows: config.rows,
			});
		},

		// Kill the web client's dedicated terminal PTY
		killTerminalForWeb: (sessionId: string) => {
			const processManager = getProcessManager();
			if (!processManager) {
				logger.warn('processManager is null for killTerminalForWeb', 'WebServer');
				return false;
			}
			const terminalSessionId = `${sessionId}-terminal`;
			if (!processManager.get(terminalSessionId)) {
				return true; // Already gone
			}
			logger.info(`Killing terminal PTY for web client: ${terminalSessionId}`, 'WebServer');
			return processManager.kill(terminalSessionId);
		},
	});
}
