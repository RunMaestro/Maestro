/**
 * IPC Handler Utilities
 *
 * Provides utilities for creating consistent IPC handlers with standardized
 * error handling, logging, and response formats.
 *
 * Benefits:
 * - Reduces boilerplate try-catch blocks across 50+ handlers
 * - Standardized error handling and logging
 * - Consistent response format: { success: boolean, data?, error? }
 * - Process manager validation helper
 */

import { ProcessManager } from '../process-manager';
import { logger } from './logger';
import { captureException } from './sentry';
import { serializeError } from '../../shared/serializeError';
import { isSshUnreachableMessage } from '../../shared/sshConnection';

/**
 * Error subclass for expected, user-facing IPC failures (validation errors,
 * missing user-supplied paths, disabled features, etc.) that should still be
 * logged and returned as `{ success: false, error }` without reporting to Sentry.
 */
export class ExpectedIpcError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ExpectedIpcError';
	}
}

/**
 * Standard IPC response format for operations that return data
 */
export interface IpcSuccessResponse<T = unknown> {
	success: true;
	data: T;
}

export interface IpcErrorResponse {
	success: false;
	error: string;
}

export type IpcResponse<T = unknown> = IpcSuccessResponse<T> | IpcErrorResponse;

/**
 * Standard IPC response format for operations with custom result shapes
 * (e.g., { success: true, files: [], tree: [] })
 */
export type IpcCustomResponse<T extends Record<string, unknown>> =
	| (T & { success: true })
	| { success: false; error: string };

/**
 * Options for the IPC handler wrapper
 */
export interface CreateHandlerOptions {
	/** Log context prefix (e.g., '[AutoRun]') */
	context: string;
	/** Operation name for logging (e.g., 'listDocs') */
	operation: string;
	/** Whether to log success (default: true) */
	logSuccess?: boolean;
	/** Additional data to log on success */
	successLogData?: Record<string, unknown>;
	/**
	 * Runs before the handler; throw to refuse the call (e.g. a switched-off
	 * Encore Feature). The throw is reported like any handler failure. Honored
	 * by every `create*Handler` wrapper in this file.
	 */
	precondition?: () => void;
	/**
	 * Optional predicate to classify expected, user-facing failures (e.g.
	 * `isExpectedRemoteError` or domain conflict errors) so they stay out of
	 * Sentry while still being logged and returned as `{ success: false, error }`.
	 * Errors that are instances of {@link ExpectedIpcError}, and an SSH host that
	 * could not be reached, are always treated as expected.
	 */
	isExpectedError?: (error: unknown) => boolean;
}

/**
 * Factory for a bound handler-options helper so handler modules don't each
 * redefine `const handlerOpts = (operation, logSuccess = ...) => ({ context, operation, logSuccess })`.
 */
export function createHandlerOpts(
	context: string,
	defaultLogSuccess = true,
	extra?: Partial<CreateHandlerOptions>
): (operation: string, logSuccess?: boolean) => CreateHandlerOptions {
	return (operation: string, logSuccess = defaultLogSuccess): CreateHandlerOptions => ({
		...extra,
		context,
		operation,
		logSuccess,
	});
}

/**
 * Creates a wrapped IPC handler that standardizes error handling and logging.
 *
 * Usage:
 * ```typescript
 * ipcMain.handle('autorun:listDocs', createHandler(
 *   { context: '[AutoRun]', operation: 'listDocs' },
 *   async (folderPath: string) => {
 *     const files = await scanDirectory(folderPath);
 *     return { files, tree: files }; // Returned as { success: true, files, tree }
 *   }
 * ));
 * ```
 *
 * On error, returns `{ success: false, error: "Error message" }`
 *
 * @param options - Handler options including log context and operation name
 * @param handler - Async handler function that receives IPC arguments
 * @returns Wrapped handler function with error handling
 */
export function createHandler<TArgs extends unknown[], TResult extends Record<string, unknown>>(
	options: CreateHandlerOptions,
	handler: (...args: TArgs) => Promise<TResult>
): (...args: TArgs) => Promise<IpcCustomResponse<TResult>> {
	const {
		context,
		operation,
		logSuccess = true,
		successLogData,
		precondition,
		isExpectedError,
	} = options;

	return async (...args: TArgs): Promise<IpcCustomResponse<TResult>> => {
		try {
			precondition?.();
			const result = await handler(...args);

			if (logSuccess) {
				logger.info(`${operation} success`, context, successLogData);
			}

			return { success: true, ...result };
		} catch (error) {
			logger.error(`${operation} error`, context, serializeError(error));
			let expected =
				error instanceof ExpectedIpcError ||
				(error instanceof Error && isSshUnreachableMessage(error.message));
			if (!expected && isExpectedError) {
				try {
					expected = isExpectedError(error);
				} catch (classifierError) {
					logger.error(
						`${operation} isExpectedError error`,
						context,
						serializeError(classifierError)
					);
				}
			}
			if (!expected) {
				void captureException(error, { context, operation });
			}
			return { success: false, error: String(error) };
		}
	};
}

/**
 * Creates a wrapped IPC handler that returns data in the standard format.
 *
 * Usage:
 * ```typescript
 * ipcMain.handle('myHandler', createDataHandler(
 *   { context: '[MyContext]', operation: 'doSomething' },
 *   async (arg1: string) => {
 *     const data = await processData(arg1);
 *     return data; // Returned as { success: true, data }
 *   }
 * ));
 * ```
 *
 * @param options - Handler options including log context and operation name
 * @param handler - Async handler function
 * @returns Wrapped handler function with { success, data } response
 */
export function createDataHandler<TArgs extends unknown[], TData>(
	options: CreateHandlerOptions,
	handler: (...args: TArgs) => Promise<TData>
): (...args: TArgs) => Promise<IpcResponse<TData>> {
	return createHandler(options, async (...args: TArgs) => ({ data: await handler(...args) }));
}

/**
 * Creates a simple handler that just wraps the operation in try-catch
 * and logs errors. Does not transform the return value.
 *
 * Usage:
 * ```typescript
 * ipcMain.handle('process:write', withErrorLogging(
 *   { context: '[ProcessManager]', operation: 'write' },
 *   async (sessionId: string, data: string) => {
 *     return processManager.write(sessionId, data);
 *   }
 * ));
 * ```
 *
 * @param options - Handler options including log context and operation name
 * @param handler - Async handler function
 * @returns Wrapped handler function with error logging
 */
export function withErrorLogging<TArgs extends unknown[], TResult>(
	options: Pick<CreateHandlerOptions, 'context' | 'operation'>,
	handler: (...args: TArgs) => Promise<TResult>
): (...args: TArgs) => Promise<TResult> {
	const { context, operation } = options;

	return async (...args: TArgs): Promise<TResult> => {
		try {
			return await handler(...args);
		} catch (error) {
			logger.error(`${operation} error`, context, serializeError(error));
			throw error;
		}
	};
}

/**
 * Creates a simple IPC handler for use with ipcMain.handle() that just wraps
 * the operation in try-catch and logs errors. Does not transform the return value.
 *
 * This is the ipcMain.handle() version of withErrorLogging - it strips the event
 * argument before calling the handler.
 *
 * @param options - Handler options including log context and operation name
 * @param handler - Async handler function that receives IPC arguments (without event)
 * @returns Wrapped handler function compatible with ipcMain.handle
 */
export function withIpcErrorLogging<TArgs extends unknown[], TResult>(
	options: Pick<CreateHandlerOptions, 'context' | 'operation'>,
	handler: (...args: TArgs) => Promise<TResult>
): (_event: unknown, ...args: TArgs) => Promise<TResult> {
	const wrapped = withErrorLogging(options, handler);
	return (_event: unknown, ...args: TArgs) => wrapped(...args);
}

/**
 * Creates a wrapped IPC handler for use with ipcMain.handle().
 *
 * This is the same as createHandler but returns a function compatible with
 * ipcMain.handle, which passes (event, ...args) to the callback. The event
 * argument is stripped before calling the handler.
 *
 * @param options - Handler options including log context and operation name
 * @param handler - Async handler function that receives IPC arguments (without event)
 * @returns Wrapped handler function compatible with ipcMain.handle
 */
export function createIpcHandler<TArgs extends unknown[], TResult extends Record<string, unknown>>(
	options: CreateHandlerOptions,
	handler: (...args: TArgs) => Promise<TResult>
): (_event: unknown, ...args: TArgs) => Promise<IpcCustomResponse<TResult>> {
	const wrapped = createHandler(options, handler);
	return (_event: unknown, ...args: TArgs) => wrapped(...args);
}

/**
 * Creates a wrapped IPC handler for use with ipcMain.handle() that returns
 * data in the standard { success, data } format.
 *
 * @param options - Handler options including log context and operation name
 * @param handler - Async handler function that receives IPC arguments (without event)
 * @returns Wrapped handler function compatible with ipcMain.handle
 */
export function createIpcDataHandler<TArgs extends unknown[], TData>(
	options: CreateHandlerOptions,
	handler: (...args: TArgs) => Promise<TData>
): (_event: unknown, ...args: TArgs) => Promise<IpcResponse<TData>> {
	const wrapped = createDataHandler(options, handler);
	return (_event: unknown, ...args: TArgs) => wrapped(...args);
}

/**
 * Gets the ProcessManager instance and throws if not initialized.
 *
 * @param getProcessManager - Function that returns ProcessManager or null
 * @returns ProcessManager instance
 * @throws Error if ProcessManager is not initialized
 */
export function requireProcessManager(
	getProcessManager: () => ProcessManager | null
): ProcessManager {
	return requireDependency(getProcessManager, 'Process manager');
}

/**
 * Generic require utility for other manager dependencies.
 *
 * @param getter - Function that returns the dependency or null/undefined
 * @param name - Name of the dependency for default error message
 * @param errorMessage - Optional custom error message when not initialized
 * @returns The dependency instance
 * @throws Error if dependency is not initialized
 */
export function requireDependency<T>(
	getter: () => T | null | undefined,
	name: string,
	errorMessage?: string
): T {
	const dependency = getter();
	if (!dependency) {
		throw new Error(errorMessage ?? `${name} not initialized`);
	}
	return dependency;
}
