import {
	Agent,
	createServer,
	request,
	type IncomingMessage,
	type IncomingHttpHeaders,
} from 'node:http';
import type { Socket } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { invalidateTailnetCache, tailnetDestination } from './tailnet';
import { directTailnetOrigin } from './tailnet-origin';
import { lanDestination, lanOrigin } from './lan';
import {
	ADMISSION_HEADER,
	CONNECT_PATH,
	CONNECT_TCP_PATH,
	CONNECT_WS_PATH,
	DEVICE_CREDENTIAL_RE,
} from './pairing/protocol';

const RELAY_UPSTREAM_TIMEOUT_MS = 15_000;
const RELAY_UPGRADE_TIMEOUT_MS = 10_000;
const RELAY_KEEPALIVE_MS = 15_000;
const RELAY_CONNECT_ERROR_CODES = new Set([
	'ECONNREFUSED',
	'EHOSTUNREACH',
	'EHOSTDOWN',
	'ENETUNREACH',
	'EADDRNOTAVAIL',
	'ETIMEDOUT',
	'ECONNRESET',
	'EPIPE',
]);

function isUpstreamConnectError(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false;
	const code = (error as NodeJS.ErrnoException).code;
	if (code && RELAY_CONNECT_ERROR_CODES.has(code)) return true;
	const message = error instanceof Error ? error.message : '';
	return /timed out/i.test(message);
}

export interface RelayTunnel {
	stop(): Promise<void>;
	resetConnections?(): void;
}

/** Private browser adapter: localhost remains a secure browser context, upstream binds the verified private interface.
 * Never a general proxy. Only the selected paired host's application subtree and credential are accepted.
 */
export async function openTailnetRelay(
	endpoint: URL,
	credential: string,
	signal: AbortSignal,
	peerId: string,
	preferredPort?: number,
	allowPortFallback = true,
	onBindingError?: (error: Error) => void
): Promise<{ url: URL; tunnel: RelayTunnel }> {
	const origin = directTailnetOrigin(endpoint.origin);
	return openPairedRelay(
		endpoint,
		credential,
		signal,
		origin,
		async () => {
			const binding = await tailnetDestination(origin, signal);
			if (binding.peerId !== peerId)
				throw new Error('The Tailscale node identity changed. Verify and pair again.');
			return binding;
		},
		(next, initial) => next.device === initial.device && next.tailnet === initial.tailnet,
		preferredPort,
		allowPortFallback,
		onBindingError,
		true
	);
}

/**
 * Keep the browser on loopback while binding plain HTTP upstream to an eligible same-subnet LAN interface.
 * The paired credential authorizes only the selected host; this relay adds no transport encryption.
 */
export async function openLanRelay(
	endpoint: URL,
	credential: string,
	signal: AbortSignal,
	preferredPort?: number,
	allowPortFallback = true,
	onBindingError?: (error: Error) => void
): Promise<{ url: URL; tunnel: RelayTunnel }> {
	const origin = lanOrigin(endpoint.origin);
	return openPairedRelay(
		endpoint,
		credential,
		signal,
		origin,
		() => lanDestination(origin, signal),
		() => true,
		preferredPort,
		allowPortFallback,
		onBindingError,
		false
	);
}

/**
 * Relay only the paired application's subtree, stripping browser credentials and rejecting external redirects.
 * Pin the initial destination/interface and close every tracked socket on abort or explicit stop.
 */
async function openPairedRelay<T extends { hostname: string; port: number; localAddress: string }>(
	endpoint: URL,
	credential: string,
	signal: AbortSignal,
	origin: string,
	readDestination: () => Promise<T>,
	sameIdentity: (next: T, initial: T) => boolean,
	preferredPort?: number,
	allowPortFallback = true,
	onBindingError?: (error: Error) => void,
	isTailnet = false
): Promise<{ url: URL; tunnel: RelayTunnel }> {
	if (endpoint.pathname !== CONNECT_PATH || !DEVICE_CREDENTIAL_RE.test(credential))
		throw new Error('Invalid paired private connection.');
	const initial = await readDestination();
	let bound = initial,
		checkedAt = Date.now(),
		checking: Promise<typeof initial> | undefined;
	const createHttpAgent = () =>
		new Agent({
			keepAlive: true,
			keepAliveMsecs: RELAY_KEEPALIVE_MS,
			maxSockets: 64,
			maxFreeSockets: 12,
		});
	// Dedicated keep-alive pool bound to this relay's verified private localAddress; destroyed on stop() or wake reset.
	let httpAgent = createHttpAgent();
	const resetConnections = () => {
		httpAgent.destroy();
		httpAgent = createHttpAgent();
	};
	/** Share destination checks for two seconds and reject any departure from the initial network binding. */
	const destination = async () => {
		if (signal.aborted) throw new Error('Connection canceled.');
		if (Date.now() - checkedAt < 2000) return bound;
		checking ??= readDestination()
			.then((next) => {
				if (
					!sameIdentity(next, initial) ||
					next.hostname !== initial.hostname ||
					next.port !== initial.port ||
					next.localAddress !== initial.localAddress
				) {
					const drift = new Error('Private network changed. Reconnect explicitly.');
					resetConnections();
					onBindingError?.(drift);
					throw drift;
				}
				bound = next;
				checkedAt = Date.now();
				return next;
			})
			.finally(() => {
				checking = undefined;
			});
		return checking;
	};
	const sockets = new Set<Socket>();

	let stopped: Promise<void> | undefined;
	const track = (socket: Socket) => {
		if (sockets.has(socket)) return;
		socket.setNoDelay?.(true);
		socket.setKeepAlive?.(true, RELAY_KEEPALIVE_MS);
		sockets.add(socket);
		socket.once('close', () => sockets.delete(socket));
	};
	const accepted = (req: IncomingMessage) => {
		const auth = req.headers[ADMISSION_HEADER];
		if (
			typeof auth !== 'string' ||
			Buffer.byteLength(auth) !== Buffer.byteLength(credential) ||
			!timingSafeEqual(Buffer.from(auth), Buffer.from(credential))
		)
			return false;
		if (
			req.headers.host !== local.host ||
			(req.headers.origin && req.headers.origin !== local.origin) ||
			!req.url?.startsWith('/')
		)
			return false;
		const url = new URL(req.url, local);
		return (
			url.origin === local.origin &&
			(url.pathname === CONNECT_PATH || url.pathname.startsWith(CONNECT_PATH + '/'))
		);
	};
	const headers = (req: IncomingMessage, websocket = false) => {
		const result: IncomingHttpHeaders = { ...req.headers, host: endpoint.host };
		for (const key of Object.keys(result))
			if (
				key.startsWith('x-forwarded-') ||
				[
					'forwarded',
					'proxy-authorization',
					'proxy-connection',
					'cookie',
					'authorization',
				].includes(key)
			)
				delete result[key];
		if (result.origin) result.origin = origin;
		if (!websocket) {
			delete result.connection;
			delete result['keep-alive'];
		}
		return result;
	};
	const server = createServer(async (req, res) => {
		if (!accepted(req)) {
			res.writeHead(403).end();
			return;
		}
		try {
			const binding = await destination();
			if (signal.aborted || req.destroyed) {
				res.destroy();
				return;
			}
			const upstream = request(
				origin + req.url,
				{
					...binding,
					agent: httpAgent,
					timeout: RELAY_UPSTREAM_TIMEOUT_MS,
					method: req.method,
					headers: headers(req),
					signal,
				},
				(response) => {
					// Apply the timeout only until upstream headers arrive so slow downloads and paused media streams are never truncated.
					upstream.setTimeout(0);
					const output = { ...response.headers };
					delete output['set-cookie'];
					if (output.location) {
						const target = new URL(output.location, origin);
						if (
							target.origin !== origin ||
							!(target.pathname === CONNECT_PATH || target.pathname.startsWith(CONNECT_PATH + '/'))
						) {
							response.destroy();
							res.writeHead(502).end();
							return;
						}
						output.location = local.origin + target.pathname + target.search + target.hash;
					}
					res.writeHead(response.statusCode ?? 502, output);
					response.on('error', (err) => res.destroy(err));
					response.pipe(res);
				}
			);
			upstream.on('socket', track);
			upstream.on('timeout', () => {
				upstream.destroy(new Error('Upstream HTTP request timed out'));
			});
			upstream.on('error', (err) => {
				if (isTailnet && isUpstreamConnectError(err)) invalidateTailnetCache();
				if (res.headersSent) {
					res.destroy(err);
					return;
				}
				res.writeHead(502).end();
			});
			res.on('close', () => {
				if (!res.writableEnded) upstream.destroy();
			});
			req.pipe(upstream);
		} catch {
			if (!res.headersSent) res.writeHead(502);
			res.end();
		}
	});
	server.on('connection', track);
	server.on('upgrade', async (req, socket, head) => {
		if (
			!accepted(req) ||
			![CONNECT_WS_PATH, CONNECT_TCP_PATH].includes(new URL(req.url!, local).pathname)
		) {
			socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
			return;
		}
		try {
			const binding = await destination();
			if (signal.aborted || socket.destroyed) {
				socket.destroy();
				return;
			}
			const upstream = request(origin + req.url, {
				...binding,
				agent: false,
				timeout: RELAY_UPGRADE_TIMEOUT_MS,
				headers: headers(req, true),
				signal,
			});
			const abortUpstream = () => upstream.destroy();
			socket.once('close', abortUpstream);
			upstream.on('socket', track);
			upstream.on('timeout', () => {
				upstream.destroy(new Error('Upstream WebSocket upgrade timed out'));
			});
			upstream.on('upgrade', (response, remote, remoteHead) => {
				socket.removeListener('close', abortUpstream);
				remote.setTimeout(0);
				track(remote);
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\n' +
						response.rawHeaders.reduce(
							(s, _v, i, a) => (i % 2 ? s : s + a[i] + ': ' + a[i + 1] + '\r\n'),
							''
						) +
						'\r\n'
				);
				if (remoteHead.length) socket.write(remoteHead);
				if (head.length) remote.write(head);
				remote.on('error', () => socket.destroy());
				socket.on('error', () => remote.destroy());
				remote.on('close', () => socket.destroy());
				socket.on('close', () => remote.destroy());
				socket.pipe(remote).pipe(socket);
			});
			upstream.on('response', (response) => {
				socket.removeListener('close', abortUpstream);
				socket.end(
					'HTTP/1.1 ' + (response.statusCode ?? 502) + ' Rejected\r\nConnection: close\r\n\r\n'
				);
				response.destroy();
			});
			upstream.on('error', (err) => {
				socket.removeListener('close', abortUpstream);
				if (isTailnet && isUpstreamConnectError(err)) invalidateTailnetCache();
				socket.destroy();
			});
			upstream.end();
		} catch {
			socket.destroy();
		}
	});
	const stop = (): Promise<void> =>
		(stopped ??= new Promise((resolve) => {
			signal.removeEventListener('abort', onAbort);
			httpAgent.destroy();
			for (const socket of sockets) socket.destroy();
			server.close(() => resolve());
		}));
	const onAbort = () => {
		void stop();
	};
	const listen = (port: number) =>
		new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(port, '127.0.0.1', () => {
				server.removeListener('error', reject);
				resolve();
			});
		});
	try {
		await listen(preferredPort ?? 0);
	} catch (error) {
		if (
			!allowPortFallback ||
			!preferredPort ||
			(error as NodeJS.ErrnoException).code !== 'EADDRINUSE'
		)
			throw error;
		await listen(0);
	}
	// Guard against post-listen accept errors (Windows accept UNKNOWN, EMFILE) crashing Lite.
	server.on('error', (error: NodeJS.ErrnoException) => {
		onBindingError?.(error);
	});
	const address = server.address();
	if (!address || typeof address === 'string') {
		await stop();
		throw new Error('Private browser transport unavailable.');
	}
	const local = new URL('http://127.0.0.1:' + address.port + CONNECT_PATH);
	signal.addEventListener('abort', onAbort, { once: true });
	if (signal.aborted) {
		await stop();
		throw new Error('Connection canceled.');
	}
	return { url: local, tunnel: { stop, resetConnections } };
}
