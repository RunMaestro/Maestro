/**
 * Close a Fastify server without waiting for its clients.
 *
 * `server.close()` is polite: it sends each WebSocket a close frame, which a
 * hostile client can leave unanswered for 30 seconds, and it waits for every
 * HTTP request in flight, which a hostile client can hold open for minutes.
 * That is right for a restart and wrong for a cutoff.
 */

import type { FastifyInstance } from 'fastify';

/** How often connections that arrived during the close are dropped. */
const DROP_INTERVAL_MS = 50;

function dropConnections(server: FastifyInstance): void {
	// Upgraded sockets are not in the HTTP server's list, so each needs its own call.
	for (const socket of server.websocketServer?.clients ?? []) socket.terminate();
	server.server.closeAllConnections();
}

/** Stop listening and destroy every connection. Resolves once the server is closed. */
export async function closeServerNow(server: FastifyInstance): Promise<void> {
	const closing = server.close();
	dropConnections(server);
	// A connection accepted before the listener closed would hold `closing` open.
	const sweep = setInterval(() => dropConnections(server), DROP_INTERVAL_MS);
	try {
		await closing;
	} finally {
		clearInterval(sweep);
	}
}
