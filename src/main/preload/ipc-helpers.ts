/**
 * Shared IPC helpers for preload modules.
 *
 * Wraps the standard `ipcRenderer.on` / `ipcRenderer.removeListener` lifecycle
 * and pass-through `ipcRenderer.invoke` bindings so preload factories do not
 * repeat handler boilerplate per channel.
 */

import { ipcRenderer, type IpcRendererEvent } from 'electron';

export function subscribeIpc<T extends unknown[]>(
	channel: string,
	callback: (...args: T) => void
): () => void {
	const handler = (_event: IpcRendererEvent, ...args: T) => callback(...args);
	ipcRenderer.on(channel, handler);
	return () => {
		ipcRenderer.removeListener(channel, handler);
	};
}

type FallbackValue =
	| ((error: unknown) => unknown)
	| string
	| number
	| boolean
	| null
	| undefined
	| Record<string, unknown>
	| unknown[];

function resolveFallback(fallback: FallbackValue, error: unknown): unknown {
	return typeof fallback === 'function' ? fallback(error) : fallback;
}

/**
 * Subscribe to a request-response IPC channel where the last argument is the
 * reply channel. If the callback throws synchronously or rejects, sends
 * `fallback` on the reply channel so the caller does not hang, then rethrows
 * unless `rethrow: false` is specified.
 */
export function subscribeIpcWithFallback<T extends [...unknown[], string]>(
	channel: string,
	fallback: FallbackValue,
	callback: (...args: T) => void | Promise<void>,
	options?: { rethrow?: boolean }
): () => void {
	const rethrow = options?.rethrow !== false;
	return subscribeIpc<T>(channel, (...args) => {
		const responseChannel = args[args.length - 1] as string;
		const onFail = (err: unknown) => {
			ipcRenderer.send(responseChannel, resolveFallback(fallback, err));
			if (rethrow) throw err;
		};
		try {
			Promise.resolve(callback(...args)).catch(onFail);
		} catch (err) {
			onFail(err);
		}
	});
}

/**
 * Subscribe to a request-response IPC channel where the last argument is the
 * reply channel. If the callback throws synchronously, sends `fallback` on the
 * reply channel before rethrowing.
 */
export function subscribeIpcSyncFallback<T extends [...unknown[], string]>(
	channel: string,
	fallback: FallbackValue,
	callback: (...args: T) => void
): () => void {
	return subscribeIpc<T>(channel, (...args) => {
		const responseChannel = args[args.length - 1] as string;
		try {
			callback(...args);
		} catch (err) {
			ipcRenderer.send(responseChannel, resolveFallback(fallback, err));
			throw err;
		}
	});
}

/**
 * Create a typed pass-through wrapper around `ipcRenderer.invoke(channel, ...args)`.
 */
export function invokeChannel<TArgs extends unknown[], TResult>(
	channel: string
): (...args: TArgs) => Promise<TResult> {
	return (...args: TArgs): Promise<TResult> => ipcRenderer.invoke(channel, ...args);
}

/**
 * Create a namespace-scoped invoke helper (`prefix:method`) for pass-through
 * preload modules.
 */
export function bindInvoke(prefix: string) {
	return <TArgs extends unknown[], TResult>(
		method: string
	): ((...args: TArgs) => Promise<TResult>) => invokeChannel<TArgs, TResult>(`${prefix}:${method}`);
}
