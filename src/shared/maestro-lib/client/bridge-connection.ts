// WebSocket connection to the running Maestro desktop app's bridge: send a
// message, wait for its typed reply. Uses the discovery file (./discovery) to
// find the server.
//
// Moved into maestro-lib from src/cli/services/maestro-client.ts, where the
// class was `MaestroClient`. In the library that name belongs to the client
// interface the TUI programs against (Plans/maestro-tui-client-api.md, decision
// C8), so the class is `BridgeConnection` here. The CLI keeps `MaestroClient`
// and `withMaestroClient` as aliases, so maestro-cli does not change.

import WebSocket from 'ws';
import { readFileSync } from 'fs';
import { isIP } from 'net';
import { CALLER_RUN_PROOF_FILE_ENV_VAR, CALLER_RUN_PROOF_HEADER } from '../../agentDelegation';
import {
	readCliServerInfo,
	readCliServerInfoFrom,
	isCliServerRunning,
	isPidAlive,
	isDialableEndpoint,
	type CliServerInfo,
	type ExplicitHostEndpoint,
} from './discovery';
import { CLI_SECRET_HEADER } from '../../webLogin';
import { CREW_FEDERATION_MAX_FRAME_BYTES, CREW_MIRROR_RESULT_TYPE } from '../../crew/types';
import { MaestroNotRunningError } from './not-running';

const CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_COMMAND_TIMEOUT_MS = 10000;

function hexDigitValue(byte: number): number {
	if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
	if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
	if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
	return -1;
}

function isJsonWhitespace(byte: number): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/**
 * Streaming, zero-allocation JSON envelope scanner that checks whether a raw
 * WebSocket payload has a top-level (object brace depth 1, array depth 0)
 * `"type"` property whose string value equals `target` (e.g. `crew_mirror_result`),
 * decoding `\uXXXX` escapes in both key and value without allocating the whole
 * payload or false-matching nested/quoted strings in unrelated replies.
 */
function rawWsDataHasTopLevelType(data: WebSocket.RawData, target: string): boolean {
	const chunks: Uint8Array[] = Buffer.isBuffer(data)
		? [data]
		: Array.isArray(data)
			? data
			: data instanceof ArrayBuffer
				? [new Uint8Array(data)]
				: [Buffer.from(String(data), 'utf8')];

	let startedRoot = false;
	let objectDepth = 0;
	let arrayDepth = 0;
	type TopEnvelopeState = 'expect_key_or_end' | 'expect_colon' | 'expect_value' | 'in_value';
	const envelope: { topState: TopEnvelopeState } = { topState: 'expect_key_or_end' };
	let lastKeyWasType = false;

	let inString = false;
	let stringRole: 'skip' | 'key' | 'type_value' = 'skip';
	let escaped = false;
	let unicodeDigitsRemaining = 0;
	let unicodeCodeUnit = 0;
	let matchTarget = '';
	let matchPos = 0;
	let matchOverflowed = false;

	const feedDecodedChar = (codeUnit: number): void => {
		if (stringRole === 'skip' || matchOverflowed) return;
		if (matchPos < matchTarget.length && codeUnit === matchTarget.charCodeAt(matchPos)) {
			matchPos += 1;
		} else {
			matchOverflowed = true;
		}
	};

	const finishString = (): boolean => {
		inString = false;
		if (stringRole === 'key') {
			lastKeyWasType = !matchOverflowed && matchPos === matchTarget.length;
			envelope.topState = 'expect_colon';
		} else if (stringRole === 'type_value') {
			if (!matchOverflowed && matchPos === matchTarget.length) {
				return true;
			}
			envelope.topState = 'in_value';
			lastKeyWasType = false;
		}
		stringRole = 'skip';
		return false;
	};

	for (const chunk of chunks) {
		for (let i = 0; i < chunk.byteLength; i++) {
			const b = chunk[i];
			if (!inString) {
				if (isJsonWhitespace(b)) continue;
				if (!startedRoot) {
					if (b !== 0x7b) return false; // Root must be a JSON object '{'
					startedRoot = true;
					objectDepth = 1;
					envelope.topState = 'expect_key_or_end';
					continue;
				}
				if (b === 0x22) {
					// '"'
					inString = true;
					escaped = false;
					unicodeDigitsRemaining = 0;
					unicodeCodeUnit = 0;
					if (objectDepth === 1 && arrayDepth === 0 && envelope.topState === 'expect_key_or_end') {
						stringRole = 'key';
						matchTarget = 'type';
						matchPos = 0;
						matchOverflowed = false;
					} else if (
						objectDepth === 1 &&
						arrayDepth === 0 &&
						envelope.topState === 'expect_value' &&
						lastKeyWasType
					) {
						stringRole = 'type_value';
						matchTarget = target;
						matchPos = 0;
						matchOverflowed = false;
					} else {
						stringRole = 'skip';
						if (objectDepth === 1 && arrayDepth === 0 && envelope.topState === 'expect_value') {
							envelope.topState = 'in_value';
							lastKeyWasType = false;
						}
					}
					continue;
				}
				if (b === 0x7b) {
					// '{'
					if (objectDepth === 1 && arrayDepth === 0 && envelope.topState === 'expect_value') {
						envelope.topState = 'in_value';
						lastKeyWasType = false;
					}
					objectDepth += 1;
					continue;
				}
				if (b === 0x7d) {
					// '}'
					objectDepth -= 1;
					if (objectDepth <= 0) return false;
					continue;
				}
				if (b === 0x5b) {
					// '['
					if (objectDepth === 1 && arrayDepth === 0 && envelope.topState === 'expect_value') {
						envelope.topState = 'in_value';
						lastKeyWasType = false;
					}
					arrayDepth += 1;
					continue;
				}
				if (b === 0x5d) {
					// ']'
					arrayDepth -= 1;
					if (arrayDepth < 0) return false;
					continue;
				}
				if (objectDepth === 1 && arrayDepth === 0) {
					if (b === 0x3a && envelope.topState === 'expect_colon') {
						// ':'
						envelope.topState = 'expect_value';
					} else if (b === 0x2c) {
						// ','
						envelope.topState = 'expect_key_or_end';
						lastKeyWasType = false;
					} else if (envelope.topState === 'expect_value') {
						envelope.topState = 'in_value';
						lastKeyWasType = false;
					}
				}
				continue;
			}

			if (unicodeDigitsRemaining > 0) {
				const hex = hexDigitValue(b);
				if (hex < 0) {
					unicodeDigitsRemaining = 0;
					matchOverflowed = true;
					if (b === 0x22 && finishString()) return true;
					continue;
				}
				unicodeCodeUnit = (unicodeCodeUnit << 4) | hex;
				unicodeDigitsRemaining -= 1;
				if (unicodeDigitsRemaining === 0) {
					feedDecodedChar(unicodeCodeUnit);
				}
				continue;
			}
			if (escaped) {
				escaped = false;
				if (b === 0x75) {
					// \uXXXX
					unicodeDigitsRemaining = 4;
					unicodeCodeUnit = 0;
				} else if (b === 0x22 || b === 0x5c || b === 0x2f) {
					feedDecodedChar(b);
				} else {
					matchOverflowed = true;
				}
				continue;
			}
			if (b === 0x5c) {
				escaped = true;
				continue;
			}
			if (b === 0x22) {
				if (finishString()) return true;
				continue;
			}
			feedDecodedChar(b);
		}
	}
	return false;
}

/**
 * Thrown when the running app echoes a command back unhandled - i.e. it does
 * not recognize the message type. From a desktop this almost always means the
 * app is an older build than this client (a new command was added since the app
 * was last built/restarted). Carrying a distinct type lets callers map it to the
 * `Unsupported` exit code and print a "rebuild/restart the app" hint instead of
 * a generic timeout.
 *
 * A headless host (`maestro-cli host`) echoes too, for a different reason: it
 * serves the runtime's commands and has no window to serve the rest with. So
 * the message names the peer that answered, and does not send someone with no
 * desktop running off to restart one.
 */
export class UnsupportedCommandError extends Error {
	readonly commandType: string;
	/**
	 * The peer that echoed. A caller that can answer from disk falls back only
	 * for `'headless'`: an old desktop build is a different problem and keeps
	 * its "rebuild and restart" hint.
	 */
	readonly hostKind: CliServerInfo['hostKind'];
	constructor(commandType: string, hostKind?: CliServerInfo['hostKind']) {
		super(
			hostKind === 'headless'
				? `The headless Maestro host (\`maestro-cli host\`) does not support the '${commandType}' command. ` +
						'It may need the desktop app, or a newer build of the host.'
				: `The running Maestro app does not support the '${commandType}' command. ` +
						'It is likely an older build - rebuild and restart the desktop app, then retry.'
		);
		this.name = 'UnsupportedCommandError';
		this.commandType = commandType;
		this.hostKind = hostKind;
	}
}

/** Thrown when the app was reachable but did not answer a command in time. */
export class CommandTimeoutError extends Error {
	readonly responseType: string;
	constructor(responseType: string) {
		super(
			`Timed out waiting for the Maestro app to respond (expected '${responseType}'). ` +
				'The app is reachable but its renderer did not reply - it may be busy or unresponsive.'
		);
		this.name = 'CommandTimeoutError';
		this.responseType = responseType;
	}
}

/**
 * Thrown when the socket ended with a call in flight (`closedByCaller: false`),
 * or when the caller disconnected first (`closedByCaller: true`). The messages
 * are the ones the CLI has always printed.
 */
export class ConnectionClosedError extends Error {
	readonly closedByCaller: boolean;
	readonly code?: number;
	readonly reason?: string;
	constructor(options: { closedByCaller: boolean; code?: number; reason?: string }) {
		super(
			options.closedByCaller
				? 'Client disconnected'
				: `Connection closed${options.code ? ` (code=${options.code})` : ''}${
						options.reason ? `: ${options.reason}` : ''
					}`
		);
		this.name = 'ConnectionClosedError';
		this.closedByCaller = options.closedByCaller;
		this.code = options.code;
		this.reason = options.reason;
	}
}

/**
 * Options that keep the CLI's behavior as the default: a bare
 * `new BridgeConnection()` reads the no-argument discovery, matches a reply by
 * type when its request id is unknown, and reports nothing but replies.
 */
export interface BridgeConnectionOptions {
	/** Read discovery from this data dir instead of the CLI's own derivation. */
	userDataDir?: string;
	/**
	 * Dial this bridge on 127.0.0.1 instead of reading any discovery file. Wins over
	 * `userDataDir` and `MAESTRO_CLI_HOST`. Its pid is not checked (it may name a process on
	 * another machine), and no caller-run proof is sent: that proof is for the local desktop.
	 */
	endpoint?: ExplicitHostEndpoint;
	/** Extra query parameters on the upgrade URL (`since`, `epoch` for resume). */
	query?: Record<string, string | number>;
	/**
	 * Match a reply by `requestId` only. With several calls in flight, a late
	 * reply to a timed-out call would otherwise resolve the wrong call. A call
	 * opts back into type matching with `matchByType` for the replies the host
	 * sends without a request id.
	 */
	strictReplies?: boolean;
	/** Every parsed frame that is not the reply to a pending call. */
	onFrame?: (frame: Record<string, unknown>) => void;
	/** The socket closed (not called for `disconnect()`). */
	onClose?: (code: number | undefined, reason: string | undefined) => void;
	/** Test seam. */
	WebSocketImpl?: typeof WebSocket;
}

export interface SendCommandOptions {
	/** Accept a reply of the expected type that carries no (or an unknown) request id. */
	matchByType?: boolean;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (reason: Error) => void;
	timeout: ReturnType<typeof setTimeout>;
	expectedType: string;
	/** The `type` of the message that was sent, used to match unhandled echoes. */
	sentType: string;
	/** May this call be resolved by a reply of its expected type with no request id? */
	matchByType: boolean;
}

export class BridgeConnection {
	private ws: WebSocket | null = null;
	private pendingRequests: Map<string, PendingRequest> = new Map();
	/** What kind of peer the discovery file named, so an error can say who refused. */
	private hostKind: CliServerInfo['hostKind'];

	constructor(private readonly options: BridgeConnectionOptions = {}) {}

	/**
	 * Connect to the running Maestro app.
	 * Throws `MaestroNotRunningError` when no host is running or reachable.
	 */
	async connect(): Promise<void> {
		const explicit = this.options.endpoint;
		if (explicit && !isDialableEndpoint(explicit)) {
			// Never echo the endpoint: it holds the token.
			throw new Error('Invalid host endpoint: expected a TCP port and a URL-safe path token');
		}
		const info: Pick<CliServerInfo, 'port' | 'token' | 'pid' | 'cliSecret' | 'hostKind'> | null =
			explicit
				? { ...explicit, pid: explicit.pid ?? 0 }
				: this.options.userDataDir
					? readCliServerInfoFrom(this.options.userDataDir)
					: readCliServerInfo();
		if (!info) {
			throw new MaestroNotRunningError('no-discovery-file');
		}
		this.hostKind = info.hostKind;

		// An explicit endpoint is already a loopback port: the env override does not move it.
		const remoteHost = explicit ? undefined : process.env.MAESTRO_CLI_HOST?.trim();
		// The discovery PID belongs to the desktop host, not an SSH remote.
		if (!remoteHost && !explicit) {
			const alive = this.options.userDataDir ? isPidAlive(info.pid) : isCliServerRunning();
			if (!alive) {
				throw new MaestroNotRunningError(
					'stale-discovery-file',
					`pid ${info.pid} is gone (app may have crashed)`
				);
			}
		}

		// Validate before adding the token: ws includes invalid URLs in its errors.
		let host = remoteHost || '127.0.0.1';
		if (remoteHost) {
			try {
				if (/[\s/@?#\\%]/.test(host)) throw new Error('Not a bare host');
				if (isIP(host) === 6) host = `[${host}]`;
				const parsed = new URL(`ws://${host}`);
				const hostname = parsed.hostname;
				const isIpv6 = hostname.startsWith('[') && isIP(hostname.slice(1, -1)) === 6;
				const isHostname =
					/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$/i.test(
						hostname
					);
				if ((!isIpv6 && !isHostname) || parsed.pathname !== '/' || host.endsWith(':')) {
					throw new Error('Not a bare host');
				}
			} catch {
				throw new Error(
					'Invalid MAESTRO_CLI_HOST: expected a hostname or IP address, optionally with a port'
				);
			}
		}
		const query = this.options.query
			? `?${new URLSearchParams(
					Object.entries(this.options.query).map(([key, value]): [string, string] => [
						key,
						String(value),
					])
				).toString()}`
			: '';
		// Keep the original IPv4 loopback URL when no override is configured.
		const hasPort = host.startsWith('[') ? host.includes(']:') : host.includes(':');
		const authority = hasPort ? host : `${host}:${info.port}`;
		const url = `ws://${authority}/${info.token}/ws${query}`;
		const WebSocketCtor = this.options.WebSocketImpl ?? WebSocket;
		const headers: Record<string, string> = {};
		if (info.cliSecret) headers[CLI_SECRET_HEADER] = info.cliSecret;
		const proofFile = process.env[CALLER_RUN_PROOF_FILE_ENV_VAR];
		if (proofFile && info.cliSecret && !remoteHost && !explicit) {
			try {
				const proof = readFileSync(proofFile, 'utf8');
				if (!/^[0-9a-f]{64}$/.test(proof)) throw new Error('Invalid proof');
				headers[CALLER_RUN_PROOF_HEADER] = proof;
			} catch {
				// Never expose the delivery path, file contents or OS error.
				throw new Error('CallerRunUnavailable');
			}
		}

		return new Promise<void>((resolve, reject) => {
			let settled = false;

			// The per-boot secret is what admits the CLI when Web Login is on; the
			// server never exempts a caller by address (the tunnel is loopback too).
			const ws = new WebSocketCtor(url, Object.keys(headers).length ? { headers } : undefined);

			const timeout = setTimeout(() => {
				if (!settled) {
					settled = true;
					ws.close();
					reject(new MaestroNotRunningError('connect-timeout'));
				}
			}, CONNECT_TIMEOUT_MS);

			ws.on('open', () => {
				if (settled) {
					ws.close();
					return;
				}
				settled = true;
				clearTimeout(timeout);
				this.ws = ws;
				this.setupMessageHandler();
				resolve();
			});

			ws.on('error', (err) => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				// A socket-level failure carries an errno (ECONNREFUSED, ...): nothing
				// is listening. An HTTP rejection of the upgrade has none - the app
				// answered and said no, so it is running and keeps its own error.
				if ((err as NodeJS.ErrnoException).code) {
					reject(new MaestroNotRunningError('connect-failed', err.message));
				} else {
					reject(new Error(`Failed to connect to Maestro: ${err.message}`));
				}
			});
		});
	}

	/**
	 * Send a message and wait for a typed response.
	 */
	async sendCommand<T>(
		message: Record<string, unknown>,
		responseType: string,
		timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
		commandOptions: SendCommandOptions = {}
	): Promise<T> {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
			throw new Error('Not connected to Maestro');
		}

		const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
		const sentType = typeof message.type === 'string' ? message.type : 'unknown';

		return new Promise<T>((resolve, reject) => {
			const timeout = setTimeout(() => {
				this.pendingRequests.delete(requestId);
				reject(new CommandTimeoutError(responseType));
			}, timeoutMs);

			this.pendingRequests.set(requestId, {
				resolve: resolve as (value: unknown) => void,
				reject,
				timeout,
				expectedType: responseType,
				sentType,
				matchByType: !this.options.strictReplies || commandOptions.matchByType === true,
			});

			this.ws!.send(JSON.stringify({ ...message, requestId }));
		});
	}

	/** Send a message that expects no reply (a heartbeat `ping`). */
	send(message: Record<string, unknown>): boolean {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
		this.ws.send(JSON.stringify(message));
		return true;
	}

	/** Whether the socket is open. */
	get isOpen(): boolean {
		return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
	}

	/**
	 * Disconnect gracefully.
	 */
	disconnect(): void {
		for (const [, pending] of this.pendingRequests) {
			clearTimeout(pending.timeout);
			pending.reject(new ConnectionClosedError({ closedByCaller: true }));
		}
		this.pendingRequests.clear();

		if (this.ws) {
			// Detach first so a caller-initiated close is not reported as a drop.
			this.ws.removeAllListeners('close');
			this.ws.close();
			this.ws = null;
		}
	}

	private setupMessageHandler(): void {
		if (!this.ws) return;

		this.ws.on('close', (code?: number, reason?: Buffer) => {
			const reasonStr = reason?.toString();
			for (const [, pending] of this.pendingRequests) {
				clearTimeout(pending.timeout);
				pending.reject(
					new ConnectionClosedError({ closedByCaller: false, code, reason: reasonStr })
				);
			}
			this.pendingRequests.clear();
			this.ws = null;
			this.options.onClose?.(code, reasonStr || undefined);
		});

		this.ws.on('message', (data) => {
			// Floor #7 (P0): Reject incoming Crew mirror frames > 256 KB strictly PRE-PARSE
			// (never letting RuntimeServer's 32 MB ceiling reach JSON.parse for Crew mirrors).
			const rawByteLength = Buffer.isBuffer(data)
				? data.byteLength
				: Array.isArray(data)
					? data.reduce((sum, chunk) => sum + chunk.byteLength, 0)
					: data instanceof ArrayBuffer
						? data.byteLength
						: Buffer.byteLength(String(data), 'utf8');
			if (rawByteLength > CREW_FEDERATION_MAX_FRAME_BYTES) {
				let hasPendingCrewMirror = false;
				let onlyPendingCrewMirror = this.pendingRequests.size > 0;
				for (const [, pending] of this.pendingRequests) {
					if (pending.expectedType === CREW_MIRROR_RESULT_TYPE) {
						hasPendingCrewMirror = true;
					} else {
						onlyPendingCrewMirror = false;
					}
				}
				if (
					hasPendingCrewMirror &&
					(onlyPendingCrewMirror || rawWsDataHasTopLevelType(data, CREW_MIRROR_RESULT_TYPE))
				) {
					for (const [reqId, pending] of this.pendingRequests) {
						if (pending.expectedType === CREW_MIRROR_RESULT_TYPE) {
							clearTimeout(pending.timeout);
							this.pendingRequests.delete(reqId);
							pending.reject(
								new Error(
									`Crew mirror frame (${rawByteLength} bytes) exceeds ${CREW_FEDERATION_MAX_FRAME_BYTES} byte pre-parse limit`
								)
							);
						}
					}
					return;
				}
			}

			let msg: Record<string, unknown>;
			try {
				msg = JSON.parse(data.toString()) as Record<string, unknown>;
			} catch {
				// Ignore non-JSON messages
				return;
			}
			if (rawByteLength > CREW_FEDERATION_MAX_FRAME_BYTES && msg.type === CREW_MIRROR_RESULT_TYPE) {
				for (const [reqId, pending] of this.pendingRequests) {
					if (pending.expectedType === CREW_MIRROR_RESULT_TYPE) {
						clearTimeout(pending.timeout);
						this.pendingRequests.delete(reqId);
						pending.reject(
							new Error(
								`Crew mirror frame (${rawByteLength} bytes) exceeds ${CREW_FEDERATION_MAX_FRAME_BYTES} byte pre-parse limit`
							)
						);
					}
				}
				return;
			}
			if (!this.resolvePending(msg)) this.options.onFrame?.(msg);
		});
	}

	/** Settle the pending call a frame answers. Returns false when it answers none. */
	private resolvePending(msg: Record<string, unknown>): boolean {
		const msgType = msg.type as string;
		const msgRequestId = msg.requestId as string | undefined;

		// An `echo` reply means the app didn't recognize the message type
		// (handleUnknown). Reject the matching request immediately with a
		// clear "unsupported command" error instead of waiting for the
		// full timeout - this is the signal that the running app is an
		// older build than this CLI. The original message (with its
		// requestId) is echoed back under `data`.
		if (msgType === 'echo') {
			const original = msg.data as Record<string, unknown> | undefined;
			const originalReqId =
				(original?.requestId as string | undefined) ??
				(msg.originalRequestId as string | undefined);
			const originalType =
				(msg.originalType as string | undefined) ??
				(original?.type as string | undefined) ??
				'unknown';
			if (originalReqId && this.pendingRequests.has(originalReqId)) {
				const pending = this.pendingRequests.get(originalReqId)!;
				clearTimeout(pending.timeout);
				this.pendingRequests.delete(originalReqId);
				pending.reject(new UnsupportedCommandError(originalType, this.hostKind));
				return true;
			}
			// Fall back to matching by the echoed command type.
			for (const [reqId, pending] of this.pendingRequests) {
				if (pending.matchByType && pending.sentType === originalType) {
					clearTimeout(pending.timeout);
					this.pendingRequests.delete(reqId);
					pending.reject(new UnsupportedCommandError(originalType, this.hostKind));
					return true;
				}
			}
			return true;
		}

		// Try matching by requestId first (exact match)
		if (msgRequestId && this.pendingRequests.has(msgRequestId)) {
			const pending = this.pendingRequests.get(msgRequestId)!;
			clearTimeout(pending.timeout);
			this.pendingRequests.delete(msgRequestId);
			pending.resolve(msg);
			return true;
		}

		// Fall back to matching by response type
		for (const [requestId, pending] of this.pendingRequests) {
			if (pending.matchByType && pending.expectedType === msgType) {
				clearTimeout(pending.timeout);
				this.pendingRequests.delete(requestId);
				pending.resolve(msg);
				return true;
			}
		}
		return false;
	}
}

/**
 * Helper: create a connection, connect, run action, disconnect.
 * Handles the connect/disconnect lifecycle for one-shot commands.
 */
export async function withBridgeConnection<T>(
	action: (connection: BridgeConnection) => Promise<T>
): Promise<T> {
	const connection = new BridgeConnection();
	try {
		await connection.connect();
		return await action(connection);
	} finally {
		connection.disconnect();
	}
}
