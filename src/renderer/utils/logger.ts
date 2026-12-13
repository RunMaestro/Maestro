/**
 * Structured logging utility for the renderer process
 * Sends logs to the main process via IPC
 */

import { type BaseLogLevel } from '../../shared/logger-types';
import { PerformanceMetrics } from '../../shared/performance-metrics';
import { toLoggableData } from '../../shared/serializeError';
import { isWebDesktop } from './runtimeContext';

// Re-export for backwards compatibility
export type LogLevel = BaseLogLevel;

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
	debug: 0,
	info: 1,
	warn: 2,
	error: 3,
};

function parseLogLevelPriority(level: unknown): number | null {
	if (typeof level === 'string' && level in LOG_LEVEL_PRIORITY) {
		return LOG_LEVEL_PRIORITY[level as LogLevel];
	}
	return null;
}

class RendererLogger {
	private minLevelPriority = 0;
	private seededLoggerApi: unknown = null;
	private hasExplicitLevelUpdate = false;
	private unsubscribeLevelChange: (() => void) | null = null;

	private ensureLevelSync(): void {
		if (typeof window === 'undefined') return;
		const loggerApi = window.maestro?.logger;
		if (!loggerApi || loggerApi === this.seededLoggerApi) return;

		this.unsubscribeLevelChange?.();
		this.unsubscribeLevelChange = null;
		this.seededLoggerApi = loggerApi;
		this.minLevelPriority = 0;
		this.hasExplicitLevelUpdate = false;

		if (typeof loggerApi.onLogLevelChanged === 'function') {
			this.unsubscribeLevelChange = loggerApi.onLogLevelChanged((level: string) => {
				if (this.seededLoggerApi !== loggerApi) return;
				const parsed = parseLogLevelPriority(level);
				if (parsed !== null) {
					this.hasExplicitLevelUpdate = true;
					this.minLevelPriority = parsed;
				}
			});
		}

		if (typeof loggerApi.getLogLevel === 'function') {
			void Promise.resolve(loggerApi.getLogLevel())
				.then((level) => {
					if (this.seededLoggerApi !== loggerApi || this.hasExplicitLevelUpdate) return;
					const parsed = parseLogLevelPriority(level);
					if (parsed !== null) {
						this.minLevelPriority = parsed;
					}
				})
				.catch(() => {
					// Keep default pass-through priority if main logger level cannot be read.
				});
		}
	}

	private shouldLog(level: LogLevel): boolean {
		// Only filter locally on Electron desktop where main pushes `logger:levelChanged`
		// to every BrowserWindow. Web-desktop stays pass-through so changing the log
		// level on the host never leaves browser clients stuck on a stale cached level.
		if (isWebDesktop()) return true;
		this.ensureLevelSync();
		return LOG_LEVEL_PRIORITY[level] >= this.minLevelPriority;
	}

	setMinLevel(level: LogLevel): void {
		const parsed = parseLogLevelPriority(level);
		if (parsed !== null) {
			this.hasExplicitLevelUpdate = true;
			this.minLevelPriority = parsed;
		}
	}

	debug(message: string, context?: string, data?: unknown): void {
		if (!this.shouldLog('debug')) return;
		window.maestro?.logger?.log('debug', message, context, toLoggableData(data));
	}

	info(message: string, context?: string, data?: unknown): void {
		if (!this.shouldLog('info')) return;
		window.maestro?.logger?.log('info', message, context, toLoggableData(data));
	}

	warn(message: string, context?: string, data?: unknown): void {
		if (!this.shouldLog('warn')) return;
		window.maestro?.logger?.log('warn', message, context, toLoggableData(data));
	}

	error(message: string, context?: string, data?: unknown): void {
		if (!this.shouldLog('error')) return;
		window.maestro?.logger?.log('error', message, context, toLoggableData(data));
	}
}

// Export singleton instance
export const logger = new RendererLogger();

// ============================================================================
// Performance Metrics for Renderer Process
// ============================================================================

/**
 * Renderer process performance metrics instances.
 * Each component/module can get its own metrics instance.
 *
 * All metrics are logged at debug level and sent to the main process.
 */
const rendererPerfInstances = new Map<string, PerformanceMetrics>();

/**
 * Get or create a performance metrics instance for a renderer component.
 *
 * @param context - Name of the component (e.g., 'DocumentGraph', 'UsageDashboard')
 * @returns PerformanceMetrics instance for the component
 */
export function getRendererPerfMetrics(context: string): PerformanceMetrics {
	let instance = rendererPerfInstances.get(context);
	if (!instance) {
		instance = new PerformanceMetrics(context, (message, ctx) => logger.debug(message, ctx), false);
		rendererPerfInstances.set(context, instance);
	}
	return instance;
}
