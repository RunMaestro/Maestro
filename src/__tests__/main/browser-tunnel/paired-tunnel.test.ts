/**
 * The tunnel to a paired host, over real sockets: the browser's end (SOCKS5) on one side and the
 * host's TCP route on the other. The device grant is the route test's (`liteConnectionRoutes`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { once } from 'node:events';
import { openLocalProxy, type LocalProxy } from '../../../main/browser-tunnel/local-proxy';
import { pairedRemoteTunnel } from '../../../main/browser-tunnel/paired-tunnel';
import type { RemoteTunnel } from '../../../main/browser-tunnel/remote-tunnel';
import {
	registerPairedTcpRoute,
	type TcpAdmission,
} from '../../../main/web-server/routes/pairedTcpRoute';
import { ADMISSION_HEADER } from '../../../main/lite/pairing/protocol';
import type { PeerTransportLease } from '../../../shared/maestro-lib/client/peer-connection';

const LOOPBACK = '127.0.0.1';
let admission: TcpAdmission;
let host: FastifyInstance;
let devServer: Server;
let accepted: Socket[];
let tunnel: RemoteTunnel;
let proxy: LocalProxy;

async function startHost(port = 0): Promise<number> {
	host = Fastify();
	await host.register(websocket);
	await host.register(async (scope) => {
		registerPairedTcpRoute(scope, (request) =>
			request.headers[ADMISSION_HEADER] === 'credential' ? admission : 'refused'
		);
	});
	await host.listen({ port, host: LOOPBACK });
	return (host.server.address() as AddressInfo).port;
}

const devPort = () => (devServer.address() as AddressInfo).port;

beforeEach(async () => {
	admission = 'granted';
	accepted = [];
	// Speaks first, then echoes.
	devServer = createServer((socket) => {
		accepted.push(socket);
		socket.on('error', () => {});
		socket.write('hello ');
		socket.pipe(socket);
	});
	devServer.listen(0, LOOPBACK);
	await once(devServer, 'listening');
	const port = await startHost();
	const lease = {
		state: () => ({
			status: 'up',
			endpoint: { wsUrl: `ws://${LOOPBACK}:${port}/ws`, credential: 'credential' },
		}),
		onChange: () => () => {},
		restart: vi.fn(),
		release: vi.fn(async () => {}),
	} as unknown as PeerTransportLease;
	tunnel = pairedRemoteTunnel(lease, { machine: 'Studio', backoffInitialMs: 20 });
	proxy = await openLocalProxy((client) => tunnel.handle(client));
});

afterEach(async () => {
	await tunnel.release();
	await proxy.close();
	for (const socket of accepted) socket.destroy();
	devServer.close();
	await host.close();
});

const state = (wanted: string) =>
	vi.waitFor(() => expect(tunnel.status().state).toBe(wanted), { interval: 5, timeout: 4000 });

/** Ask the proxy for a name the way Chromium does. Answers the SOCKS reply code and the socket. */
async function socksConnect(name: string, port: number) {
	const socket = connect(proxy.port, LOOPBACK);
	socket.on('error', () => {});
	let received = Buffer.alloc(0);
	socket.on('data', (chunk) => (received = Buffer.concat([received, chunk])));
	const bytes = (count: number) =>
		vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(count), { interval: 5 });
	socket.write(Buffer.from([5, 1, 0]));
	await bytes(2);
	const target = Buffer.from(name, 'latin1');
	socket.write(
		Buffer.concat([
			Buffer.from([5, 1, 0, 3, target.length]),
			target,
			Buffer.from([port >> 8, port & 0xff]),
		])
	);
	await bytes(12);
	return { socket, code: received[3], text: () => received.subarray(12).toString() };
}

describe('pairedRemoteTunnel', () => {
	it('carries both directions to a name the host resolves, the first bytes of the server too', async () => {
		await state('up');
		const page = await socksConnect('localhost', devPort());
		expect(page.code).toBe(0);
		page.socket.write('world');
		await vi.waitFor(() => expect(page.text()).toBe('hello world'), { interval: 5 });

		page.socket.destroy();
		await vi.waitFor(() => expect(accepted[0].destroyed).toBe(true), { interval: 5 });
	});

	it('answers "refused" for a port nobody listens on, and stays up', async () => {
		await state('up');
		const port = devPort();
		devServer.close();
		expect((await socksConnect(LOOPBACK, port)).code).toBe(5);
		expect(tunnel.status()).toEqual({ state: 'up' });
	});

	it('goes down with the host, drops pages meanwhile, and comes back with it', async () => {
		await state('up');
		const port = (host.server.address() as AddressInfo).port;
		await host.close();
		await state('down');
		expect(tunnel.status().error).toMatch(/Studio/);

		const page = connect(proxy.port, LOOPBACK);
		page.on('error', () => {});
		await once(page, 'close');
		expect(accepted).toHaveLength(0);

		await startHost(port);
		await state('up');
	});

	it('reaches nothing for a device without the grant', async () => {
		await state('up');
		admission = 'refused';
		expect((await socksConnect('localhost', devPort())).code).not.toBe(0);
		expect(accepted).toHaveLength(0);
	});

	it('ends open connections when the device is unpaired, not when the host is only unsure', async () => {
		await state('up');
		const page = await socksConnect('localhost', devPort());
		expect(page.code).toBe(0);
		admission = 'unknown';
		await new Promise((resolve) => setTimeout(resolve, 2100));
		expect(page.socket.destroyed).toBe(false);

		admission = 'refused';
		await vi.waitFor(() => expect(accepted[0].destroyed).toBe(true), {
			interval: 20,
			timeout: 4000,
		});
		await state('down');
		expect(tunnel.status().error).toMatch(/Pair the two again/);
	});
});
