import { randomUUID } from 'crypto';
import { ipcMain, type BrowserWindow } from 'electron';
import { logger } from '../../utils/logger';
import { isWebContentsAvailable } from '../../utils/safe-send';

/**
 * Shared by the AutoRun control-flow and Playbooks callbacks - both bridge a
 * request to the renderer and wait for a single response on a per-call
 * channel. Extracted verbatim out of web-server-factory.ts (Phase 6
 * refactoring), where it lived inline and was used by both domains.
 */
/**
 * One request/reply round-trip with a renderer over IPC: mint a fresh response
 * channel, send it on `requestChannel`, and resolve with the renderer's reply
 * (mapped by `parse`) or `fallback` if it doesn't answer within `timeoutMs`.
 * Extracts the hand-rolled once-listener + timeout dance used by several
 * `remote:*` reads. Caller must have already confirmed the window's webContents.
 */
export function requestFromRenderer<T>(
	win: BrowserWindow,
	requestChannel: string,
	options: { fallback: T; parse?: (raw: unknown) => T; timeoutMs?: number; args?: unknown[] }
): Promise<T> {
	const { fallback, parse = (raw) => raw as T, timeoutMs = 3000, args = [] } = options;
	return new Promise<T>((resolve) => {
		const responseChannel = `${requestChannel}:response:${randomUUID()}`;
		let settled = false;
		const finish = (value: T) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutId);
			ipcMain.removeListener(responseChannel, onReply);
			resolve(value);
		};
		const onReply = (event: Electron.IpcMainEvent, raw: unknown) => {
			if (event.sender !== win.webContents) return;
			finish(parse(raw));
		};
		// Arm the timeout BEFORE listening/sending: a renderer that replies
		// synchronously to `webContents.send` would otherwise run `finish()`
		// while `timeoutId` is still in its temporal dead zone, and the
		// `clearTimeout(timeoutId)` inside it would throw a ReferenceError.
		const timeoutId = setTimeout(() => finish(fallback), timeoutMs);
		ipcMain.on(responseChannel, onReply);
		try {
			win.webContents.send(requestChannel, ...args, responseChannel);
		} catch {
			finish(fallback);
		}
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

			const timeoutMs = options.timeoutMs ?? 10000;
			const parse =
				options.parse ?? ((raw: unknown) => (raw === undefined ? options.fallback : (raw as T)));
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
					finish(parse(raw));
				};
				// Arm timeout before listening/sending so synchronous renderer replies
				// never hit `timeoutId` in its temporal dead zone.
				const timeoutId = setTimeout(() => {
					if (settled) return;
					settled = true;
					cleanup();
					const detail = options.timeoutLogDetail ? ` ${options.timeoutLogDetail}` : '';
					logger.warn(`${operation} callback timed out${detail}`, logContext);
					if (options.timeoutError) {
						reject(
							typeof options.timeoutError === 'function'
								? options.timeoutError()
								: options.timeoutError
						);
						return;
					}
					resolve(timeoutResult);
				}, timeoutMs);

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

export function createRemoteRequest(getMainWindow: () => BrowserWindow | null) {
	return function remoteRequest<T>(
		operation: string,
		channel: string,
		fallback: T,
		send: (mainWindow: BrowserWindow, responseChannel: string) => void,
		timeoutMs = 10000
	): Promise<T> {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn(`mainWindow is null for ${operation}`, 'WebServer');
			return Promise.resolve(fallback);
		}

		return new Promise((resolve) => {
			const responseChannel = `remote:${channel}:response:${randomUUID()}`;
			let resolved = false;

			const handleResponse = (_event: Electron.IpcMainEvent, result: T) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				resolve(result === undefined ? fallback : result);
			};

			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				logger.warn(`webContents is not available for ${operation}`, 'WebServer');
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve(fallback);
				return;
			}
			send(mainWindow, responseChannel);

			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				logger.warn(`${operation} callback timed out`, 'WebServer');
				resolve(fallback);
			}, timeoutMs);
		});
	};
}
