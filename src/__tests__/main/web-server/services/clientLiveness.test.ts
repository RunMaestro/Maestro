// @vitest-environment node
/**
 * Repro for #2346: a web client that stops reading (a phone asleep behind the
 * tunnel) stayed connected and every frame for it queued in main's socket
 * buffer, outside `heapUsed`. These run real sockets on loopback, and "asleep"
 * is a client whose TCP socket is paused: it neither reads nor answers pings,
 * exactly what a suspended browser does.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { AddressInfo } from 'net';
import { WebSocket, WebSocketServer } from 'ws';
import {
	sendToClient,
	startClientHeartbeat,
	watchClientLiveness,
	WS_MAX_BUFFERED_BYTES,
} from '../../../../main/web-server/services/clientLiveness';
import type { WebClient } from '../../../../main/web-server/types';

vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const ONE_MB_FRAME = 'x'.repeat(1024 * 1024);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Pair {
	server: WebSocketServer;
	/** The server's end, wrapped the way wsRoute wraps it. */
	client: WebClient;
	/** The browser's end. */
	remote: WebSocket;
	serverClosed: Promise<void>;
}

const open: Pair[] = [];

async function connectPair(options?: ConstructorParameters<typeof WebSocket>[2]): Promise<Pair> {
	const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
	await new Promise<void>((resolve) => server.once('listening', () => resolve()));
	const { port } = server.address() as AddressInfo;
	const accepted = new Promise<WebSocket>((resolve) => server.once('connection', resolve));
	const remote = new WebSocket(`ws://127.0.0.1:${port}`, options);
	remote.on('error', () => {});
	await new Promise<void>((resolve) => remote.once('open', () => resolve()));
	const socket = await accepted;
	watchClientLiveness(socket);
	const serverClosed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
	const pair = {
		server,
		client: { id: 'web-client-1', socket, connectedAt: Date.now() },
		remote,
		serverClosed,
	};
	open.push(pair);
	return pair;
}

/** Stop reading, like a browser whose tab was suspended. */
function putToSleep(remote: WebSocket): void {
	(remote as unknown as { _socket: { pause(): void } })._socket.pause();
}

afterEach(async () => {
	for (const { server, remote, client } of open.splice(0)) {
		remote.terminate();
		client.socket.terminate();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

describe('sendToClient backlog cap', () => {
	it('keeps sending to a client that reads what it is sent', async () => {
		const { client, remote } = await connectPair();
		let received = 0;
		remote.on('message', () => received++);

		for (let i = 0; i < 24; i++) {
			expect(sendToClient(client, ONE_MB_FRAME)).toBe(true);
			await sleep(5);
		}

		await vi.waitFor(() => expect(received).toBe(24), { timeout: 5000 });
		expect(client.socket.readyState).toBe(WebSocket.OPEN);
	});

	it('without the cap, a sleeping client queues everything sent to it (the leak)', async () => {
		const { client, remote } = await connectPair();
		putToSleep(remote);

		for (let i = 0; i < 40; i++) {
			client.socket.send(ONE_MB_FRAME);
			await sleep(5);
		}

		// Kernel buffers absorb a few MB; the rest sits in main, still growing.
		expect(client.socket.bufferedAmount).toBeGreaterThan(WS_MAX_BUFFERED_BYTES);
		expect(client.socket.readyState).toBe(WebSocket.OPEN);
	});

	it('drops a sleeping client once its backlog passes the cap', async () => {
		const { client, remote, serverClosed } = await connectPair();
		putToSleep(remote);

		let sends = 0;
		let peakQueued = 0;
		while (sends < 100 && sendToClient(client, ONE_MB_FRAME)) {
			sends++;
			peakQueued = Math.max(peakQueued, client.socket.bufferedAmount);
			await sleep(5);
		}

		expect(sends).toBeLessThan(100);
		// Never more than one frame (plus its header) past the cap before it is cut off.
		expect(peakQueued).toBeLessThanOrEqual(WS_MAX_BUFFERED_BYTES + ONE_MB_FRAME.length + 16);
		await serverClosed;
		expect(client.socket.readyState).toBe(WebSocket.CLOSED);
		// Nothing more is sent once it is gone.
		expect(sendToClient(client, ONE_MB_FRAME)).toBe(false);
	});
});

describe('startClientHeartbeat', () => {
	const TICK_MS = 50;

	it('keeps a client that answers pings', async () => {
		const pair = await connectPair();
		const stop = startClientHeartbeat(() => [pair.client], TICK_MS);
		try {
			await sleep(TICK_MS * 6);
			expect(pair.client.socket.readyState).toBe(WebSocket.OPEN);
		} finally {
			stop();
		}
	});

	it('terminates a sleeping client within two ticks', async () => {
		const pair = await connectPair();
		putToSleep(pair.remote);
		const stop = startClientHeartbeat(() => [pair.client], TICK_MS);
		try {
			await pair.serverClosed;
			expect(pair.client.socket.readyState).toBe(WebSocket.CLOSED);
		} finally {
			stop();
		}
	});

	it('counts an ordinary message as proof of life', async () => {
		// No automatic pong, so only the messages below keep it alive.
		const pair = await connectPair({ autoPong: false });
		const stop = startClientHeartbeat(() => [pair.client], TICK_MS);
		const chatter = setInterval(() => pair.remote.send('{"type":"ping"}'), TICK_MS / 5);
		try {
			await sleep(TICK_MS * 6);
			expect(pair.client.socket.readyState).toBe(WebSocket.OPEN);
		} finally {
			clearInterval(chatter);
			stop();
		}
	});

	it('terminates a client that neither pongs nor sends anything', async () => {
		const pair = await connectPair({ autoPong: false });
		const stop = startClientHeartbeat(() => [pair.client], TICK_MS);
		try {
			await pair.serverClosed;
		} finally {
			stop();
		}
	});
});
