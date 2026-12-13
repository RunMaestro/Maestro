/**
 * Structured logging utility for the renderer process
 * Sends logs to the main process via IPC
 */

import { type BaseLogLevel } from '../../shared/logger-types';
import { PerformanceMetrics } from '../../shared/performance-metrics';
import { toLoggableData } from '../../shared/serializeError';

// Re-export for backwards compatibility
export type LogLevel = BaseLogLevel;

class RendererLogger {
	debug(message: string, context?: string, data?: unknown): void {
		window.maestro?.logger?.log('debug', message, context, toLoggableData(data));
	}

	info(message: string, context?: string, data?: unknown): void {
		window.maestro?.logger?.log('info', message, context, toLoggableData(data));
	}

	warn(message: string, context?: string, data?: unknown): void {
		window.maestro?.logger?.log('warn', message, context, toLoggableData(data));
	}

	error(message: string, context?: string, data?: unknown): void {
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
