/**
 * Web client liveness: the server side of the socket heartbeat, and the cap on
 * what one client may have queued.
 *
 * Without these a client that stopped reading (a phone asleep behind the
 * tunnel, a laptop lid closed on a browser tab) stayed in `webClients` for as
 * long as TCP kept the connection up, and every broadcast for it piled up in
 * main's socket write buffer. That buffer is external memory, outside
 * `heapUsed`, and it grew 5-15 MB per 2.5 minutes during a looping Auto Run
 * (#2346). The browser shim already pings the server, but that only lets the
 * CLIENT notice a dead server; nothing let the server notice a dead client.
 *
 * Both guards drop the client by terminating its socket, never by skipping
 * frames: every broadcast carries a `seq`, so a client that silently lost
 * frames would carry on with a desynced view. A terminated web-desktop client
 * reconnects with its last `seq` and is replayed what it missed from the
 * BroadcastService ring, or reloads when the gap outran the ring.
 */

import { WebSocket } from 'ws';
import { logger } from '../../utils/logger';
import type { WebClient } from '../types';

const LOG_CONTEXT = 'WebServer:Liveness';

/**
 * How often every client is pinged. A client that has sent nothing since the
 * previous ping (no pong, no message) is terminated on the next tick, so a
 * client that went quiet is gone 30-60 s later. Browsers and the `ws` client
 * maestro-cli uses answer pings on their own; only a client that is not running
 * stays silent.
 */
export const WS_HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * The most bytes one client may have queued in main before it is dropped.
 * Twice the BroadcastService replay ring (8 MB), so a resuming client that is
 * still draining a full replay is not cut off by the next broadcast. A sleeping
 * client normally trips the heartbeat long before it gets here: the ping waits
 * in the same queue, so a client that cannot drain this much cannot answer it
 * either.
 */
export const WS_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;

/** Sockets pinged since they last sent anything. */
const awaitingProofOfLife = new WeakSet<WebSocket>();

/**
 * Count every inbound frame as proof of life, a pong or an ordinary message.
 * Called once per socket, when it connects.
 */
export function watchClientLiveness(socket: WebSocket): void {
	const alive = () => awaitingProofOfLife.delete(socket);
	socket.on('pong', alive);
	socket.on('message', alive);
}

function terminateClient(client: WebClient, reason: string): void {
	logger.warn(`Dropping web client ${client.id}: ${reason}`, LOG_CONTEXT);
	awaitingProofOfLife.delete(client.socket);
	// `terminate`, not `close`: a close frame would wait behind the very backlog
	// we are trying to free. Destroying the socket releases the buffer now and
	// emits 'close', which removes the client from `webClients`.
	client.socket.terminate();
}

/**
 * Send one frame to one client. Returns false, and sends nothing, when the
 * socket is not open or when the client is so far behind that it was dropped.
 * Every server-to-client frame after the initial sync goes through here.
 */
export function sendToClient(
	client: WebClient,
	data: string,
	onSent?: (error?: Error) => void
): boolean {
	const { socket } = client;
	if (socket.readyState !== WebSocket.OPEN) return false;
	const queued = socket.bufferedAmount ?? 0;
	if (queued > WS_MAX_BUFFERED_BYTES) {
		terminateClient(
			client,
			`${Math.round(queued / (1024 * 1024))} MB queued, over the ${WS_MAX_BUFFERED_BYTES / (1024 * 1024)} MB cap`
		);
		return false;
	}
	if (onSent) socket.send(data, onSent);
	else socket.send(data);
	return true;
}

/**
 * Ping every client on an interval and terminate the ones that did not answer
 * the previous ping. Returns the function that stops it.
 */
export function startClientHeartbeat(
	getClients: () => Iterable<WebClient>,
	intervalMs: number = WS_HEARTBEAT_INTERVAL_MS
): () => void {
	const timer = setInterval(() => {
		for (const client of getClients()) {
			const { socket } = client;
			if (socket.readyState !== WebSocket.OPEN) continue;
			if (awaitingProofOfLife.has(socket)) {
				terminateClient(client, `no answer to a ping in ${Math.round(intervalMs / 1000)} s`);
				continue;
			}
			awaitingProofOfLife.add(socket);
			socket.ping();
		}
	}, intervalMs);
	timer.unref?.();
	return () => clearInterval(timer);
}
