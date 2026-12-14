/**
 * Structured logging utility for the renderer process
 * Sends logs to the main process via IPC
 */

import { type BaseLogLevel } from '../../shared/logger-types';
import { isBridgeTransportReady, WEB_BRIDGE_STATE_EVENT } from '../../shared/bridgeError';
import { PerformanceMetrics } from '../../shared/performance-metrics';
import { toLoggableData } from '../../shared/serializeError';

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
	private syncGeneration = 0;
	private unsubscribeLevelChange: (() => void) | null = null;
	private unsubscribeBridgeState: (() => void) | null = null;

	private refreshLogLevel(loggerApi: NonNullable<typeof window.maestro>['logger']): void {
		if (typeof loggerApi?.getLogLevel !== 'function') return;
		const requestGen = ++this.syncGeneration;
		void Promise.resolve(loggerApi.getLogLevel())
			.then((level) => {
				if (this.seededLoggerApi !== loggerApi || this.syncGeneration !== requestGen) return;
				const parsed = parseLogLevelPriority(level);
				if (parsed !== null) {
					this.minLevelPriority = parsed;
				}
			})
			.catch(() => {
				// Keep current priority if main logger level cannot be read.
			});
	}

	private ensureLevelSync(): void {
		if (typeof window === 'undefined') return;
		const loggerApi = window.maestro?.logger;
		if (!loggerApi || loggerApi === this.seededLoggerApi) return;

		this.unsubscribeLevelChange?.();
		this.unsubscribeLevelChange = null;
		this.unsubscribeBridgeState?.();
		this.unsubscribeBridgeState = null;
		this.seededLoggerApi = loggerApi;
		this.minLevelPriority = 0;
		this.syncGeneration = 0;

		if (typeof loggerApi.onLogLevelChanged === 'function') {
			this.unsubscribeLevelChange = loggerApi.onLogLevelChanged((level: string) => {
				if (this.seededLoggerApi !== loggerApi) return;
				const parsed = parseLogLevelPriority(level);
				if (parsed !== null) {
					this.syncGeneration++;
					this.minLevelPriority = parsed;
				}
			});
		}

		if (typeof window.addEventListener === 'function') {
			const onBridgeState = (event: Event) => {
				if (this.seededLoggerApi !== loggerApi) return;
				const state = (event as CustomEvent<{ state?: string }>).detail?.state;
				if (state === 'connected') {
					this.refreshLogLevel(loggerApi);
				}
			};
			window.addEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
			this.unsubscribeBridgeState = () => {
				window.removeEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
			};
		}

		if (isBridgeTransportReady()) {
			this.refreshLogLevel(loggerApi);
		}
	}

	private shouldLog(level: LogLevel): boolean {
		this.ensureLevelSync();
		return LOG_LEVEL_PRIORITY[level] >= this.minLevelPriority;
	}

	setMinLevel(level: LogLevel): void {
		const parsed = parseLogLevelPriority(level);
		if (parsed !== null) {
			this.syncGeneration++;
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
