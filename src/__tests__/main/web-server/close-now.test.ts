/**
 * A cutoff must not depend on the client it cuts off. These run a real server
 * against clients that refuse to leave.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { connect, type AddressInfo, type Socket } from 'node:net';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { closeServerNow } from '../../../main/web-server/close-now';

const sockets: Socket[] = [];

async function startServer() {
	const server = Fastify();
	const received: string[] = [];
	await server.register(websocket);
	server.get('/ws', { websocket: true }, (socket) => {
		socket.on('message', (data) => received.push(String(data)));
	});
	server.post('/slow', async () => 'done');
	await server.listen({ port: 0, host: '127.0.0.1' });
	return { server, received, port: (server.server.address() as AddressInfo).port };
}

interface StubbornClient {
	/**
	 * Resolves once the server has let go of the connection. This client ignores a
	 * hang-up, so it keeps sending: only a connection that is gone answers with a reset.
	 */
	cutOff(): Promise<void>;
}

/** A raw client that sends `request` and then never answers, and never hangs up. */
async function stubbornClient(port: number, request: string): Promise<StubbornClient> {
	const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
	sockets.push(socket);
	socket.on('error', () => {});
	const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
	await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
	socket.write(request);
	return {
		cutOff: async () => {
			const sending = setInterval(() => socket.write('x'), 5);
			await closed.finally(() => clearInterval(sending));
		},
	};
}

describe('closeServerNow', () => {
	afterEach(() => {
		for (const socket of sockets.splice(0)) socket.destroy();
	});

	it('destroys a WebSocket that ignores the close frame and a request that never ends', async () => {
		const { server, port } = await startServer();
		const upgrade =
			'GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
			'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';
		const ws = await stubbornClient(port, upgrade);
		const slow = await stubbornClient(
			port,
			'POST /slow HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 999\r\n\r\nx'
		);
		await expect.poll(() => server.websocketServer.clients.size, { interval: 5 }).toBe(1);

		await closeServerNow(server);
		await Promise.all([ws.cutOff(), slow.cutOff()]);
		expect(server.server.listening).toBe(false);
	}, 5000);
});
