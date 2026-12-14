import { randomUUID } from 'crypto';
import { ipcMain, type BrowserWindow } from 'electron';
import { logger } from '../../utils/logger';
import { isWebContentsAvailable } from '../../utils/safe-send';
import type { WebServerCallbacks } from '../managers/CallbackRegistry';

interface CoreRendererRequestOptions<T> {
	fallback: T;
	timeoutFallback?: T;
	timeoutError?: Error | (() => Error);
	timeoutMs: number;
	parse: (raw: unknown) => T;
	args?: unknown[];
	send?: (win: BrowserWindow, responseChannel: string) => void;
	responseId?: string;
	onTimeout?: () => void;
}

/**
 * Shared single-round-trip IPC helper: arms the timeout before registering the
 * listener and sending so a synchronous renderer reply never hits `timeoutId`
 * in its temporal dead zone, validates `event.sender`, and cleans up on settle.
 */
function sendRendererRequest<T>(
	win: BrowserWindow,
	channel: string,
	options: CoreRendererRequestOptions<T>
): Promise<T> {
	const timeoutResult =
		options.timeoutFallback !== undefined ? options.timeoutFallback : options.fallback;

	return new Promise<T>((resolve, reject) => {
		const responseChannel = `${channel}:response:${options.responseId ?? randomUUID()}`;
		let settled = false;
		const cleanup = () => {
			clearTimeout(timeoutId);
			ipcMain.removeListener(responseChannel, onReply);
		};
		const finish = (value: T) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(value);
		};
		const onReply = (event: Electron.IpcMainEvent, raw: unknown) => {
			if (event.sender !== win.webContents) return;
			finish(options.parse(raw));
		};
		// Arm timeout before listening/sending so synchronous renderer replies
		// never hit `timeoutId` in its temporal dead zone.
		const timeoutId = setTimeout(() => {
			if (settled) return;
			settled = true;
			cleanup();
			options.onTimeout?.();
			if (options.timeoutError) {
				reject(
					typeof options.timeoutError === 'function' ? options.timeoutError() : options.timeoutError
				);
				return;
			}
			resolve(timeoutResult);
		}, options.timeoutMs);

		ipcMain.on(responseChannel, onReply);
		try {
			if (options.send) {
				options.send(win, responseChannel);
			} else {
				win.webContents.send(channel, ...(options.args ?? []), responseChannel);
			}
		} catch {
			finish(options.fallback);
		}
	});
}

/**
 * One request/reply round-trip with a renderer over IPC: mint a fresh response
 * channel, send it on `requestChannel`, and resolve with the renderer's reply
 * (mapped by `parse`) or `fallback` if it doesn't answer within `timeoutMs`.
 * Caller must have already confirmed the window's webContents.
 */
export function requestFromRenderer<T>(
	win: BrowserWindow,
	requestChannel: string,
	options: { fallback: T; parse?: (raw: unknown) => T; timeoutMs?: number; args?: unknown[] }
): Promise<T> {
	return sendRendererRequest(win, requestChannel, {
		fallback: options.fallback,
		parse: options.parse ?? ((raw) => raw as T),
		timeoutMs: options.timeoutMs ?? 3000,
		args: options.args,
	});
}

export interface RendererRequestOptions<T> {
	/** Default value returned on empty reply, send error, or (unless overridden) unavailability/timeout. */
	fallback: T;
	/** Value returned when the window or webContents is unavailable. Defaults to `fallback`. */
	unavailableFallback?: T;
	/** Value returned specifically when webContents is unavailable. Defaults to `unavailableFallback ?? fallback`. */
	webContentsUnavailableFallback?: T;
	/** Value returned on timeout. Defaults to `fallback`. */
	timeoutFallback?: T;
	/** Error rejected on timeout instead of resolving `timeoutFallback`. */
	timeoutError?: Error | (() => Error);
	/** Timeout in milliseconds. Defaults to 10000. */
	timeoutMs?: number;
	/** Transform raw renderer reply. Defaults to `(raw) => (raw === undefined ? fallback : (raw as T))`. */
	parse?: (raw: unknown) => T;
	/** Positional arguments sent before `responseChannel` when `send` is omitted. */
	args?: unknown[];
	/** Custom sender when `responseChannel` is not the final argument. */
	send?: (win: BrowserWindow, responseChannel: string) => void;
	/** Explicit response channel suffix (defaults to a fresh UUID). */
	responseId?: string;
	/** Logger context. Defaults to `'WebServer'`. */
	logContext?: string;
	/** Optional detail appended to the timeout warning (e.g. `'for session abc'`). */
	timeoutLogDetail?: string;
}

export interface RendererBridge {
	request<T>(operation: string, channel: string, options: RendererRequestOptions<T>): Promise<T>;
	send(operation: string, channel: string, ...args: unknown[]): boolean;
}

/**
 * Create a window-scoped IPC bridge for main-to-renderer remote callbacks.
 * Handles window/webContents liveness checks, timeout-before-send arming,
 * `event.sender` validation, and listener cleanup in one place.
 */
export function createRendererBridge(
	getWindow: () => BrowserWindow | null,
	defaultLogContext = 'WebServer'
): RendererBridge {
	return {
		request<T>(operation: string, channel: string, options: RendererRequestOptions<T>): Promise<T> {
			const logContext = options.logContext ?? defaultLogContext;
			const unavailable =
				options.unavailableFallback !== undefined ? options.unavailableFallback : options.fallback;
			const win = getWindow();
			if (!win) {
				logger.warn(`mainWindow is null for ${operation}`, logContext);
				return Promise.resolve(unavailable);
			}
			if (!isWebContentsAvailable(win)) {
				logger.warn(`webContents is not available for ${operation}`, logContext);
				return Promise.resolve(
					options.webContentsUnavailableFallback !== undefined
						? options.webContentsUnavailableFallback
						: unavailable
				);
			}

			return sendRendererRequest(win, channel, {
				fallback: options.fallback,
				timeoutFallback: options.timeoutFallback,
				timeoutError: options.timeoutError,
				timeoutMs: options.timeoutMs ?? 10000,
				parse:
					options.parse ?? ((raw: unknown) => (raw === undefined ? options.fallback : (raw as T))),
				args: options.args,
				send: options.send,
				responseId: options.responseId,
				onTimeout: () => {
					const detail = options.timeoutLogDetail ? ` ${options.timeoutLogDetail}` : '';
					logger.warn(`${operation} callback timed out${detail}`, logContext);
				},
			});
		},

		send(operation: string, channel: string, ...args: unknown[]): boolean {
			const win = getWindow();
			if (!win) {
				logger.warn(`mainWindow is null for ${operation}`, defaultLogContext);
				return false;
			}
			if (!isWebContentsAvailable(win)) {
				logger.warn(`webContents is not available for ${operation}`, defaultLogContext);
				return false;
			}
			win.webContents.send(channel, ...args);
			return true;
		},
	};
}

type CallbackArgs<K extends keyof WebServerCallbacks> = Parameters<
	NonNullable<WebServerCallbacks[K]>
>;
type CallbackResult<K extends keyof WebServerCallbacks> = Awaited<
	ReturnType<NonNullable<WebServerCallbacks[K]>>
>;

export type BridgeCallbackSpec<K extends keyof WebServerCallbacks> =
	| { send: true; channel?: string; mapArgs?: (...args: CallbackArgs<K>) => unknown[] }
	| (Omit<RendererRequestOptions<CallbackResult<K>>, 'args' | 'timeoutLogDetail'> & {
			channel?: string;
			mapArgs?: (...args: CallbackArgs<K>) => unknown[];
			timeoutLogDetail?: string | ((...args: CallbackArgs<K>) => string | undefined);
	  });

/**
 * Build a partial `WebServerCallbacks` object from 1:1 `callbackKey -> 'remote:' + callbackKey`
 * bridge specs, eliminating repetitive arrow wrappers across callback modules.
 */
export function createBridgeCallbacks<K extends keyof WebServerCallbacks>(
	bridge: RendererBridge,
	specs: { [P in K]: BridgeCallbackSpec<P> }
): Pick<WebServerCallbacks, K> {
	const result: Partial<WebServerCallbacks> = {};
	for (const key of Object.keys(specs) as K[]) {
		const spec = specs[key];
		const channel = spec.channel ?? `remote:${key}`;
		if ('send' in spec && spec.send) {
			result[key] = (async (...args: unknown[]) => {
				const mapped = spec.mapArgs ? spec.mapArgs(...(args as CallbackArgs<K>)) : args;
				return bridge.send(key, channel, ...mapped);
			}) as WebServerCallbacks[K];
		} else {
			const reqSpec = spec as Exclude<BridgeCallbackSpec<K>, { send: true }>;
			result[key] = ((...args: unknown[]) => {
				const mapped = reqSpec.mapArgs ? reqSpec.mapArgs(...(args as CallbackArgs<K>)) : args;
				const timeoutLogDetail =
					typeof reqSpec.timeoutLogDetail === 'function'
						? reqSpec.timeoutLogDetail(...(args as CallbackArgs<K>))
						: reqSpec.timeoutLogDetail;
				return bridge.request(key, channel, {
					...reqSpec,
					args: mapped,
					timeoutLogDetail,
				});
			}) as WebServerCallbacks[K];
		}
	}
	return result as Pick<WebServerCallbacks, K>;
}
