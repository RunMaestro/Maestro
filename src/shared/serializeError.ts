/**
 * Error text that survives JSON and IPC, and reads well when shown.
 *
 * `JSON.stringify(new Error('x'))` is `{}`: `name`, `message` and `stack` are
 * not enumerable. A log entry that carries a raw Error therefore reaches the
 * System Log Viewer (and the log file) as `{}`, and the reason for the failure
 * is lost. Both loggers pass their `data` through `toLoggableData()` so every
 * Error is copied into a plain object before it is stored or sent.
 */

/** Return an Error's message, or `String(error)` for non-Error throws. */
export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Copy an Error's useful fields into a plain, JSON-safe object. */
export function serializeError(error: unknown): Record<string, unknown> {
	if (error instanceof Error) {
		// `cause` is ES2022; read it untyped so every tsconfig target compiles.
		const cause = (error as { cause?: unknown }).cause;
		return {
			// Own enumerable extras first (e.g. `code`, `errno`, `path` on Node
			// errors), so the standard fields below always win.
			...(error as unknown as Record<string, unknown>),
			name: error.name,
			message: error.message,
			stack: error.stack,
			...(cause !== undefined ? { cause: toLoggableData(cause) } : {}),
		};
	}
	if (typeof error === 'object' && error !== null) {
		return error as Record<string, unknown>;
	}
	return { value: String(error) };
}

/**
 * Normalize a logger `data` argument: an Error becomes a plain object, and so
 * does an Error held directly by a plain object's own key (the common
 * `logger.error(msg, ctx, { error })` shape). Everything else passes through
 * unchanged, by reference when nothing needed converting.
 */
export function toLoggableData(data: unknown): unknown {
	if (data instanceof Error) return serializeError(data);
	if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
	if (Object.getPrototypeOf(data) !== Object.prototype) return data;

	let copy: Record<string, unknown> | null = null;
	for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
		if (value instanceof Error) {
			copy ??= { ...(data as Record<string, unknown>) };
			copy[key] = serializeError(value);
		}
	}
	return copy ?? data;
}

const IPC_PREFIX = /^Error invoking remote method '[^']*':\s*/;
const ERROR_CLASS_PREFIX = /^[A-Za-z]*Error:\s*/;

/**
 * The message to SHOW for a rejected `window.maestro.*` call.
 *
 * Electron wraps a main-process throw as `Error invoking remote method
 * 'fs:writeFile': TypeError: <message>`. Drop that wrapper and its error
 * class, keeping the handler's complete message, including embedded colons
 * and Error text. Unwrapped messages are literal. Without an explicit
 * fallback, non-Errors keep the renderer's existing String(value) contract.
 */
export function ipcErrorMessage(error: unknown, fallback?: string): string {
	const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
	if (!text) return fallback ?? String(error);

	const unwrapped = text.replace(IPC_PREFIX, '');
	if (unwrapped !== text) return unwrapped.replace(ERROR_CLASS_PREFIX, '').trim() || fallback || '';

	// Forwarded IPC failures may already be strings. Keep unwrapped strings
	// literal for legacy renderer callers without a fallback.
	if (typeof error === 'string' && fallback === undefined) return error;
	return text.trim() || fallback || '';
}
