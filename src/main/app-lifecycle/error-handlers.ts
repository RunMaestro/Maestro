/**
 * Global error handlers for uncaught exceptions and unhandled rejections.
 * Sets up process-level error handling to prevent crashes and log errors.
 */

import { app } from 'electron';
import { logger } from '../utils/logger';

/**
 * Sets up global error handlers for the Node.js process.
 * Should be called early in application startup.
 *
 * - Catches uncaught exceptions and logs them without crashing
 * - Catches unhandled promise rejections and logs them
 * - Logs every Chromium child process (GPU, utility) that exits
 */
export function setupGlobalErrorHandlers(): void {
	process.on('uncaughtException', (error: Error) => {
		logger.error(`Uncaught Exception: ${error.message}`, 'UncaughtException', {
			stack: error.stack,
			name: error.name,
		});
		// Don't exit the process - let it continue running
	});

	process.on('unhandledRejection', (reason: unknown, promise: Promise<unknown>) => {
		const reasonMessage = reason instanceof Error ? reason.message : String(reason);
		const reasonStack = reason instanceof Error ? reason.stack : undefined;

		logger.error(`Unhandled Promise Rejection: ${reasonMessage}`, 'UnhandledRejection', {
			reason: reason,
			stack: reasonStack,
			promise: String(promise),
		});
	});

	// Renderers report through `render-process-gone` in window-crash-handlers.ts.
	// A clean exit is routine for utility processes, so it is not a warning.
	app.on('child-process-gone', (_event, { type, serviceName, name, reason, exitCode }) => {
		const level = reason === 'clean-exit' ? 'info' : 'warn';
		logger[level](
			`Child process gone: ${serviceName || name || type} (${reason})`,
			'ChildProcess',
			{
				type,
				serviceName,
				reason,
				exitCode,
			}
		);
	});
}
