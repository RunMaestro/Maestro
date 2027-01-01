/**
 * A second listener for a Fastify server that is already running.
 *
 * Fastify owns one socket. A listener made here feeds its requests and WebSocket
 * upgrades to the same routes, hooks and clients, so another address, port or
 * protocol (TLS) never means a second server with its own state. Used by the
 * private Lite listeners and the web interface's HTTPS listener.
 */

import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import { createServer as createTlsServer, type Server as TlsServer } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { logger } from './logger';
import { captureException } from './sentry';

const LISTENER_KEEPALIVE_MS = 15_000;
const EXPECTED_ACCEPT_ERROR_CODES = new Set([
	'ECONNRESET',
	'ECONNABORTED',
	'EMFILE',
	'ENFILE',
	'EPIPE',
	'UNKNOWN',
]);

export interface TlsCredentials {
	key: string;
	cert: string;
}

export interface HttpListenerOptions {
	address: string;
	/** 0 for any free port. */
	port: number;
	/** Serve TLS with this certificate; plain HTTP without it. */
	tls?: TlsCredentials;
	/** What the listener is, for the log ("Private Lite", "HTTPS"). */
	label: string;
	logContext: string;
	/** `operation` tag on a reported error. */
	operation: string;
}

export interface ForwardingListenerOptions extends HttpListenerOptions {
	/** Requests to forward; any other gets a 404. Default: all of them. */
	accepts?: (request: IncomingMessage) => boolean;
}

export interface HttpListenerHandlers {
	request: RequestListener;
	upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
}

export interface ForwardingListener {
	/** The port it listens on. */
	port: number;
	/** Close the listener and every socket on it. Safe to call again. */
	stop: () => Promise<void>;
	/** Use another certificate for new connections. Only for a TLS listener. */
	setCredentials: (tls: TlsCredentials) => void;
}

/** Open the listener; rejects when it cannot bind (port in use, no such address). */
export async function openForwardingListener(
	server: FastifyInstance,
	options: ForwardingListenerOptions
): Promise<ForwardingListener> {
	const { accepts = () => true, ...listenerOptions } = options;
	return openHttpListener(
		{
			request: (req, res) => {
				if (!accepts(req)) {
					res.writeHead(404).end();
					return;
				}
				server.routing(req, res);
			},
			upgrade: (req, socket, head) => {
				if (!accepts(req)) {
					socket.destroy();
					return;
				}
				server.server.emit('upgrade', req, socket, head);
			},
		},
		listenerOptions
	);
}

/** Open a listener with handlers of its own; rejects when it cannot bind. */
export async function openHttpListener(
	handlers: HttpListenerHandlers,
	options: HttpListenerOptions
): Promise<ForwardingListener> {
	const { address, port, tls, label, logContext, operation } = options;
	const tlsListener: TlsServer | null = tls ? createTlsServer(tls, handlers.request) : null;
	const listener = tlsListener ?? createServer(handlers.request);

	listener.on('upgrade', handlers.upgrade);
	// The TCP sockets, before any handshake, so stop() also ends a half-open one.
	const sockets = new Set<Socket>();
	listener.on('connection', (socket: Socket) => {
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
		logger.warn(`${label} listener error on ${address}: ${error.message}`, logContext, {
			code: error.code,
		});
		captureException(error, { operation, address, port, code: error.code });
		if (!error.code || !EXPECTED_ACCEPT_ERROR_CODES.has(error.code)) {
			throw error;
		}
	});

	let stopped: Promise<void> | undefined;
	return {
		port: port || (listener.address() as AddressInfo).port,
		stop: () =>
			(stopped ??= new Promise((resolve) => {
				for (const socket of sockets) socket.destroy();
				listener.close(() => resolve());
			})),
		setCredentials: (next) => tlsListener?.setSecureContext(next),
	};
}
