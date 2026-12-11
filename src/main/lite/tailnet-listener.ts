import { createServer, type IncomingMessage } from 'node:http';
import type { FastifyInstance } from 'fastify';
import type { Socket } from 'node:net';
import { isTailnetPort, TAILNET_PORT, tailnetIPv4 } from './tailnet-origin';
import { isLanPort, LAN_PORT, lanInterface } from './lan';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';

const LISTENER_KEEPALIVE_MS = 15_000;
const EXPECTED_ACCEPT_ERROR_CODES = new Set([
	'ECONNRESET',
	'ECONNABORTED',
	'EMFILE',
	'ENFILE',
	'EPIPE',
	'UNKNOWN',
]);

/** Reuses production Fastify routes on a private interface when the normal server uses another port. */
export async function listenTailnet(
	server: FastifyInstance,
	address: string,
	port = TAILNET_PORT
): Promise<() => Promise<void>> {
	if (!tailnetIPv4(address)) throw new Error('A current Tailscale interface is required.');
	if (!isTailnetPort(port)) throw new Error('Direct Tailscale listener requires a Maestro port.');
	return listenDirect(server, address, port);
}
/** Reuse an existing LAN-port server without owning its shutdown, or open a listener on the selected interface. */
export async function listenLan(
	server: FastifyInstance,
	address: string,
	port = LAN_PORT
): Promise<() => Promise<void>> {
	if (!lanInterface(address)) throw new Error('Choose an eligible private LAN interface.');
	if (!isLanPort(port)) throw new Error('Direct LAN listener requires a Maestro port.');
	const bound = server.server.address();
	if (
		bound &&
		typeof bound === 'object' &&
		bound.port === port &&
		['0.0.0.0', '::', address].includes(bound.address)
	)
		return async () => {};
	return listenDirect(server, address, port);
}
/** Route only Maestro's well-known subtree; the returned idempotent stop closes this listener and its sockets. */
async function listenDirect(
	server: FastifyInstance,
	address: string,
	port: number
): Promise<() => Promise<void>> {
	const scoped = (req: IncomingMessage) => !!req.url && req.url.startsWith('/.well-known/maestro/');
	const listener = createServer((req, res) => {
		if (!scoped(req)) {
			res.writeHead(404).end();
			return;
		}
		server.routing(req, res);
	});
	listener.on('upgrade', (req, socket, head) => {
		if (!scoped(req)) {
			socket.destroy();
			return;
		}
		server.server.emit('upgrade', req, socket, head);
	});
	const sockets = new Set<Socket>();
	listener.on('connection', (socket) => {
		socket.setNoDelay?.(true);
		socket.setKeepAlive?.(true, LISTENER_KEEPALIVE_MS);
		sockets.add(socket);
		socket.once('close', () => sockets.delete(socket));
	});
	await new Promise<void>((resolve, reject) => {
		listener.once('error', reject);
		listener.listen(port, address, () => {
			listener.removeListener('error', reject);
			resolve();
		});
	});
	// Guard against expected post-listen accept errors (Windows accept UNKNOWN, EMFILE) crashing the host.
	listener.on('error', (error: NodeJS.ErrnoException) => {
		logger.warn(`Private Lite listener error on ${address}: ${error.message}`, 'LiteListener', {
			code: error.code,
		});
		captureException(error, {
			operation: 'lite-listener:error',
			address,
			port,
			code: error.code,
		});
		if (!error.code || !EXPECTED_ACCEPT_ERROR_CODES.has(error.code)) {
			throw error;
		}
	});
	let stopped: Promise<void> | undefined;
	return () =>
		(stopped ??= new Promise((resolve) => {
			for (const socket of sockets) socket.destroy();
			listener.close(() => resolve());
		}));
}
