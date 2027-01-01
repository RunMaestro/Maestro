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
import { isIP, type Socket } from 'net';
import { CALLER_RUN_PROOF_FILE_ENV_VAR, CALLER_RUN_PROOF_HEADER } from '../../agentDelegation';
import {
	readCliServerInfo,
	readCliServerInfoFrom,
	isCliServerRunning,
	isPidAlive,
	isDialableEndpoint,
	type CliServerInfo,
	type ExplicitHostEndpoint,
	type PairedHostEndpoint,
} from './discovery';
import { FrameProgress } from './frame-progress';
import { CLI_SECRET_HEADER } from '../../webLogin';
import { MaestroNotRunningError } from './not-running';
import {
	CALLER_RUN_UNAVAILABLE_CLOSE_CODE,
	CALLER_RUN_UNAVAILABLE_CODE,
	CALLER_RUN_UNAVAILABLE_HINT,
	CALLER_RUN_UNAVAILABLE_MESSAGE,
	CallerRunUnavailableError,
	isCallerRunUnavailableClose,
} from './caller-run-unavailable';
export {
	CALLER_RUN_UNAVAILABLE_CLOSE_CODE,
	CALLER_RUN_UNAVAILABLE_CODE,
	CALLER_RUN_UNAVAILABLE_HINT,
	CALLER_RUN_UNAVAILABLE_MESSAGE,
	CallerRunUnavailableError,
	isCallerRunUnavailableClose,
};

const CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_COMMAND_TIMEOUT_MS = 10000;
/** How many more timeouts `waitWhileReceiving` grants: about two minutes at the 10 s default. */
const MAX_RECEIVING_EXTENSIONS = 11;

/** Paired-device admission header (`ADMISSION_HEADER` in `src/main/lite/pairing/protocol.ts`). */
export const PAIRED_DEVICE_CREDENTIAL_HEADER = 'x-maestro-device-credential';
/** WebSocket close code sent by a paired host when the device credential is revoked mid-session. */
export const PAIRING_REVOKED_CLOSE_CODE = 4403;

function isPairedEndpoint(endpoint: ExplicitHostEndpoint): endpoint is PairedHostEndpoint {
	return endpoint.kind === 'paired';
}

function redactCredential(text: string, credential: string | undefined): string {
	return credential ? text.split(credential).join('***') : text;
}

/** Thrown when a paired host rejects or closes the connection because access was revoked. */
export class PairingRevokedError extends Error {
	readonly statusCode?: number;
	readonly closeCode?: number;
	constructor(message: string, options: { statusCode?: number; closeCode?: number } = {}) {
		super(message);
		this.name = 'PairingRevokedError';
		this.statusCode = options.statusCode;
		this.closeCode = options.closeCode;
	}
}

/** Thrown when an HTTP upgrade fails with a transient status (such as 503 while refreshing). */
export class TransientUpgradeError extends Error {
	readonly statusCode?: number;
	constructor(message: string, statusCode?: number) {
		super(message);
		this.name = 'TransientUpgradeError';
		this.statusCode = statusCode;
	}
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
 * Thrown when the app answered a command with a generic `{ type: 'error',
 * message }` frame instead of its typed result. The message is the app's own.
 */
export class CommandRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'CommandRefusedError';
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
	/**
	 * Do not time a call out while a message is part way in. On a slow link one large message can
	 * take longer than the timeout, and the reply is that message or is queued behind it.
	 */
	waitWhileReceiving?: boolean;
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
	private callerRunUnavailable = false;
	private pairingRevoked = false;
	private pendingRequests: Map<string, PendingRequest> = new Map();
	/** What kind of peer the discovery file named, so an error can say who refused. */
	private hostKind: CliServerInfo['hostKind'];
	/** The TCP socket under `ws`, for its byte count. */
	private transport: Socket | undefined;
	/** Where the incoming messages stand. Fed only with `waitWhileReceiving`. */
	private progress = new FrameProgress();

	constructor(private readonly options: BridgeConnectionOptions = {}) {}

	/**
	 * Connect to the running Maestro app.
	 * Throws `MaestroNotRunningError` when no host is running or reachable.
	 */
	async connect(): Promise<void> {
		this.callerRunUnavailable = false;
		this.pairingRevoked = false;
		const explicit = this.options.endpoint;
		const paired = explicit && isPairedEndpoint(explicit) ? explicit : undefined;
		if (explicit && !isDialableEndpoint(explicit)) {
			// Never echo the endpoint: it holds the token or credential.
			throw new Error(
				paired
					? 'Invalid paired host endpoint: expected a valid WebSocket URL and device credential'
					: 'Invalid host endpoint: expected a TCP port and a URL-safe path token'
			);
		}

		let url: string;
		const headers: Record<string, string> = {};
		const secretToRedact = paired?.credential;
		let proofUnavailable = false;

		if (paired) {
			this.hostKind = paired.hostKind;
			const parsed = new URL(paired.wsUrl);
			parsed.searchParams.set('federationPeer', '1');
			if (this.options.query) {
				for (const [key, value] of Object.entries(this.options.query)) {
					parsed.searchParams.set(key, String(value));
				}
			}
			url = parsed.toString();
			headers[PAIRED_DEVICE_CREDENTIAL_HEADER] = paired.credential;
			if (paired.hostHeader) headers.Host = paired.hostHeader;
		} else {
			const forwarded = explicit && !isPairedEndpoint(explicit) ? explicit : undefined;
			const info: Pick<CliServerInfo, 'port' | 'token' | 'pid' | 'cliSecret' | 'hostKind'> | null =
				forwarded
					? { ...forwarded, pid: forwarded.pid ?? 0 }
					: this.options.userDataDir
						? readCliServerInfoFrom(this.options.userDataDir)
						: readCliServerInfo();
			if (!info) {
				throw new MaestroNotRunningError('no-discovery-file');
			}
			this.hostKind = info.hostKind;

			// An explicit endpoint is already a loopback port: the env override does not move it.
			const remoteHost = forwarded ? undefined : process.env.MAESTRO_CLI_HOST?.trim();
			// The discovery PID belongs to the desktop host, not an SSH remote.
			if (!remoteHost && !forwarded) {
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
			const proofFile = process.env[CALLER_RUN_PROOF_FILE_ENV_VAR];
			if (proofFile && info.cliSecret && !remoteHost && !forwarded) {
				try {
					const proof = readFileSync(proofFile, 'utf8');
					if (!/^[0-9a-f]{64}$/.test(proof)) throw new Error('Invalid proof');
					headers[CALLER_RUN_PROOF_HEADER] = proof;
				} catch {
					// Refused once the app answers, below: a crashed app leaves its discovery file, and
					// the pid in it can belong to another process by now.
					proofUnavailable = true;
				}
			}
			if (proofUnavailable) {
				// This dial only tells whether the port is open. It carries no credentials, because
				// the listener may not be Maestro.
				url = `ws://${authority}`;
			} else {
				url = `ws://${authority}/${info.token}/ws${query}`;
				if (info.cliSecret) headers[CLI_SECRET_HEADER] = info.cliSecret;
			}
		}

		const WebSocketCtor = this.options.WebSocketImpl ?? WebSocket;

		return new Promise<void>((resolve, reject) => {
			let settled = false;
			// Without the proof an app that answers is refused, whatever it answers. The error never
			// exposes the proof's path, contents or OS error.
			const rejectAnswered = (error: Error) =>
				reject(proofUnavailable ? new CallerRunUnavailableError() : error);

			// The per-boot secret is what admits the CLI when Web Login is on; the
			// server never exempts a caller by address (the tunnel is loopback too).
			const ws = new WebSocketCtor(url, Object.keys(headers).length ? { headers } : undefined);

			ws.on('upgrade', (response) => {
				this.transport = response.socket;
			});

			const timeout = setTimeout(() => {
				if (!settled) {
					settled = true;
					ws.close();
					rejectAnswered(new MaestroNotRunningError('connect-timeout'));
				}
			}, CONNECT_TIMEOUT_MS);

			ws.on('unexpected-response', (_req, res) => {
				const statusCode = res?.statusCode;
				res?.destroy?.();
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				if (paired) {
					if (statusCode === 403) {
						reject(
							new PairingRevokedError(
								'Paired access was revoked or not authorized for Federation',
								{ statusCode: 403 }
							)
						);
						return;
					}
					if (statusCode === 503) {
						reject(new TransientUpgradeError('Host transport is temporarily refreshing', 503));
						return;
					}
					if (statusCode === 404) {
						reject(new TransientUpgradeError('Host pairing endpoint returned HTTP 404', 404));
						return;
					}
				}
				rejectAnswered(
					new Error(
						`Failed to connect to Maestro: unexpected server response: ${statusCode ?? 'unknown'}`
					)
				);
			});

			ws.on('open', () => {
				if (settled) {
					ws.close();
					return;
				}
				settled = true;
				clearTimeout(timeout);
				if (proofUnavailable) {
					ws.close();
					reject(new CallerRunUnavailableError());
					return;
				}
				this.ws = ws;
				// Not in `upgrade`: a listener there starts the flow before `ws` has put back the bytes
				// that came with the upgrade response, and `ws` would never see them.
				if (this.options.waitWhileReceiving) {
					const progress = (this.progress = new FrameProgress());
					this.transport?.on('data', (chunk: Buffer) => progress.push(chunk));
				}
				this.setupMessageHandler();
				resolve();
			});

			ws.on('error', (err) => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				const safeMessage = redactCredential(err.message, secretToRedact);
				// A socket-level failure carries an errno (ECONNREFUSED, ...): nothing
				// is listening. An HTTP rejection of the upgrade has none - the app
				// answered and said no, so it is running and keeps its own error.
				// Without the proof only a refused connection counts: any other code can
				// come from a listener that accepted the socket.
				const { code } = err as NodeJS.ErrnoException;
				if (proofUnavailable ? code === 'ECONNREFUSED' : code) {
					reject(new MaestroNotRunningError('connect-failed', safeMessage));
				} else {
					rejectAnswered(new Error(`Failed to connect to Maestro: ${safeMessage}`));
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
			if (this.callerRunUnavailable) {
				throw new CallerRunUnavailableError({ closeCode: CALLER_RUN_UNAVAILABLE_CLOSE_CODE });
			}
			if (this.pairingRevoked) {
				throw new PairingRevokedError('Paired access was revoked', {
					closeCode: PAIRING_REVOKED_CLOSE_CODE,
				});
			}
			throw new Error('Not connected to Maestro');
		}

		const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
		const sentType = typeof message.type === 'string' ? message.type : 'unknown';

		return new Promise<T>((resolve, reject) => {
			let extensions = 0;
			let seenBytes = this.progress.dataBytes;
			const onTimeout = (): void => {
				const { dataBytes, messagePartWay } = this.progress;
				if (extensions < MAX_RECEIVING_EXTENSIONS && messagePartWay && dataBytes > seenBytes) {
					extensions++;
					seenBytes = dataBytes;
					pending.timeout = setTimeout(onTimeout, timeoutMs);
					return;
				}
				this.pendingRequests.delete(requestId);
				reject(new CommandTimeoutError(responseType));
			};
			const pending: PendingRequest = {
				resolve: resolve as (value: unknown) => void,
				reject,
				timeout: setTimeout(onTimeout, timeoutMs),
				expectedType: responseType,
				sentType,
				matchByType: !this.options.strictReplies || commandOptions.matchByType === true,
			};
			this.pendingRequests.set(requestId, pending);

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

	/** Bytes read off the socket so far, those of a frame that is still arriving included. */
	get bytesReceived(): number {
		return this.transport?.bytesRead ?? 0;
	}

	/**
	 * Disconnect gracefully. `lost`: the peer stopped answering, so what still waits for a reply
	 * lost its connection (the peer may have it) and was not closed by the caller.
	 */
	disconnect({ lost = false }: { lost?: boolean } = {}): void {
		for (const [, pending] of this.pendingRequests) {
			clearTimeout(pending.timeout);
			pending.reject(new ConnectionClosedError({ closedByCaller: !lost }));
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
			const isCallerUnavailable = isCallerRunUnavailableClose(code, reasonStr);
			const isPairingRevoked = code === PAIRING_REVOKED_CLOSE_CODE;
			if (isCallerUnavailable) this.callerRunUnavailable = true;
			if (isPairingRevoked) this.pairingRevoked = true;
			const error = isCallerUnavailable
				? new CallerRunUnavailableError({ closeCode: code })
				: isPairingRevoked
					? new PairingRevokedError(reasonStr || 'Paired access was revoked', { closeCode: code })
					: new ConnectionClosedError({ closedByCaller: false, code, reason: reasonStr });
			for (const [, pending] of this.pendingRequests) {
				clearTimeout(pending.timeout);
				pending.reject(error);
			}
			this.pendingRequests.clear();
			this.ws = null;
			this.options.onClose?.(code, reasonStr || undefined);
		});

		this.ws.on('message', (data) => {
			let msg: Record<string, unknown>;
			try {
				msg = JSON.parse(data.toString()) as Record<string, unknown>;
			} catch {
				// Ignore non-JSON messages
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
			// Reject here, once, so no caller can read a refusal as a typed reply
			// with its fields missing.
			if (msgType === 'error') {
				const text = typeof msg.message === 'string' && msg.message ? msg.message : null;
				pending.reject(new CommandRefusedError(text ?? 'Command failed'));
				return true;
			}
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
