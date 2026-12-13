/**
 * Preload API for logging operations
 *
 * Provides the window.maestro.logger namespace for:
 * - Application logging
 * - Log level management
 * - Real-time log subscriptions
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import type { MainLogLevel, SystemLogEntry } from '../../shared/logger-types';
import type { LogSourceId, LogSourceRead, LogSourceReadOptions } from '../../shared/logSources';

const RESOLVED_VOID: Promise<void> = Promise.resolve();

/**
 * Creates the logger API object for preload exposure
 */
export function createLoggerApi() {
	let newLogSubscribers = 0;

	return {
		log: (
			level: MainLogLevel,
			message: string,
			context?: string,
			data?: unknown
		): Promise<void> => {
			ipcRenderer.send('logger:log', level, message, context, data);
			return RESOLVED_VOID;
		},

		getLogs: (filter?: { level?: MainLogLevel; context?: string; limit?: number }) =>
			ipcRenderer.invoke('logger:getLogs', filter),

		clearLogs: () => ipcRenderer.invoke('logger:clearLogs'),

		setLogLevel: (level: string) => ipcRenderer.invoke('logger:setLogLevel', level),

		getLogLevel: () => ipcRenderer.invoke('logger:getLogLevel'),

		onLogLevelChanged: (callback: (level: string) => void) =>
			subscribeIpc('logger:levelChanged', callback),

		setMaxLogBuffer: (max: number) => ipcRenderer.invoke('logger:setMaxLogBuffer', max),

		getMaxLogBuffer: () => ipcRenderer.invoke('logger:getMaxLogBuffer'),

		// Convenience method for logging toast notifications
		toast: (title: string, data?: unknown): Promise<void> => {
			ipcRenderer.send('logger:log', 'toast', title, 'Toast', data);
			return RESOLVED_VOID;
		},

		// Convenience method for Auto Run workflow logging (cannot be turned off)
		autorun: (message: string, context?: string, data?: unknown): Promise<void> => {
			ipcRenderer.send('logger:log', 'autorun', message, context || 'AutoRun', data);
			return RESOLVED_VOID;
		},

		// Subscribe to new log entries in real-time.
		// Main forwards entries in batches via `logger:newLogBatch` to amortize
		// IPC overhead - we fan them out here so consumers keep a per-entry API.
		// Ref-counted so main skips buffering/IPC entirely when no viewer is open.
		onNewLog: (callback: (log: SystemLogEntry) => void) => {
			let active = true;
			if (newLogSubscribers === 0) {
				ipcRenderer.send('logger:subscribe');
			}
			newLogSubscribers++;
			const unsubscribe = subscribeIpc('logger:newLogBatch', (batch: SystemLogEntry[]) => {
				for (const log of batch) callback(log);
			});
			return () => {
				if (!active) return;
				active = false;
				unsubscribe();
				newLogSubscribers = Math.max(0, newLogSubscribers - 1);
				if (newLogSubscribers === 0) {
					ipcRenderer.send('logger:unsubscribe');
				}
			};
		},

		// The newest part of a file-backed log source (the model server's log).
		readLogSource: (source: LogSourceId, options?: LogSourceReadOptions): Promise<LogSourceRead> =>
			ipcRenderer.invoke('logger:readLogSource', source, options),

		// File logging (enabled by default on Windows for debugging)
		getLogFilePath: (): Promise<string> => ipcRenderer.invoke('logger:getLogFilePath'),

		isFileLoggingEnabled: (): Promise<boolean> => ipcRenderer.invoke('logger:isFileLoggingEnabled'),

		enableFileLogging: (): Promise<void> => ipcRenderer.invoke('logger:enableFileLogging'),
	};
}

export type LoggerApi = ReturnType<typeof createLoggerApi>;
