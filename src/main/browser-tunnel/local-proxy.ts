/**
 * The local end of a browser tunnel: a SOCKS5 port on 127.0.0.1 that Maestro owns.
 *
 * An Electron session names a proxy by address, so that address must stay ours for as long as a
 * session points at it. `ssh -D` gets a new port on every reconnect, and between two of them its
 * old port belongs to nobody. This port is opened once per machine and kept open: while the tunnel
 * behind it is down it accepts and drops, so a page fails instead of loading from anywhere else.
 */

import { connect, createServer, type Socket } from 'node:net';
import { pipeline, Transform, type Duplex } from 'node:stream';

export interface LocalProxy {
	port: number;
	/** Drop every connection that is open through it. New ones still go to the handler. */
	dropConnections(): void;
	close(): Promise<void>;
}

/** Listen on a free loopback port and hand each connection to `handle`. */
export async function openLocalProxy(handle: (client: Socket) => void): Promise<LocalProxy> {
	const clients = new Set<Socket>();
	const server = createServer((client) => {
		clients.add(client);
		client.setNoDelay(true);
		client.on('error', () => client.destroy());
		client.once('close', () => clients.delete(client));
		handle(client);
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.removeListener('error', reject);
			resolve();
		});
	});
	// An accept error after this point (EMFILE) costs one connection, not the app.
	server.on('error', () => {});
	server.unref();
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('No local proxy port is available.');
	const dropConnections = () => {
		for (const client of clients) client.destroy();
	};
	return {
		port: address.port,
		dropConnections,
		close: () =>
			new Promise((resolve) => {
				server.close(() => resolve());
				dropConnections();
			}),
	};
}

/**
 * Join two streams, bytes both ways. An end that closes cleanly lets the other one flush what it
 * still holds; one that fails or vanishes takes the other with it.
 */
export function splice(a: Duplex, b: Duplex): void {
	pipeline(a, b, a, () => {
		a.destroy();
		b.destroy();
	});
}

/**
 * Pass a connection on to another loopback port that speaks SOCKS5 itself (the `ssh -D` one),
 * unless it asks for a host that `isBlocked`. The far end resolves names, so only an address in
 * the request can be judged here.
 */
export function forwardSocks5(
	client: Socket,
	port: number,
	isBlocked: (host: string) => boolean
): void {
	const upstream = connect({ host: '127.0.0.1', port });
	upstream.setNoDelay(true);
	pipeline(client, socksRequestGate(isBlocked), upstream, client, () => {
		client.destroy();
		upstream.destroy();
	});
}

/** Everything a SOCKS5 client sends, with its request held back until the target is known. */
function socksRequestGate(isBlocked: (host: string) => boolean): Transform {
	let pending = Buffer.alloc(0);
	let phase: 'greeting' | 'request' | 'open' = 'greeting';
	// An older SOCKS version lays its request out differently, and no browser tab sends one.
	const wrongVersion = () => pending.length > 0 && pending[0] !== SOCKS_VERSION;
	return new Transform({
		transform(chunk: Buffer, _encoding, done) {
			if (phase === 'open') {
				done(null, chunk);
				return;
			}
			pending = Buffer.concat([pending, chunk]);
			if (phase === 'greeting' && !wrongVersion()) {
				if (pending.length < 2 || pending.length < 2 + pending[1]) {
					done();
					return;
				}
				this.push(pending.subarray(0, 2 + pending[1]));
				pending = pending.subarray(2 + pending[1]);
				phase = 'request';
			}
			const target = wrongVersion() ? 'bad' : pending.length < 4 ? null : readTarget(pending);
			if (target === null) {
				done();
			} else if (target === 'bad' || isBlocked(target.host)) {
				done(new Error('This address is not opened through a tunnel.'));
			} else {
				phase = 'open';
				done(null, pending);
			}
		},
	});
}

/** A dial that failed, with the SOCKS5 reply that says why. */
export class SocksDialError extends Error {
	constructor(
		message: string,
		readonly reply: number
	) {
		super(message);
		this.name = 'SocksDialError';
	}
}

export const SOCKS_REPLY = {
	ok: 0,
	failed: 1,
	notAllowed: 2,
	hostUnreachable: 4,
	refused: 5,
	commandNotSupported: 7,
	addressNotSupported: 8,
} as const;

const SOCKS_VERSION = 5;
const NO_AUTH = 0;
const NO_ACCEPTABLE_METHOD = 0xff;
const CONNECT = 1;
const HANDSHAKE_TIMEOUT_MS = 10_000;

function replyFrame(code: number): Buffer {
	// Version, reply, reserved, then a bound address of 0.0.0.0:0 that no client reads.
	return Buffer.from([SOCKS_VERSION, code, 0, 1, 0, 0, 0, 0, 0, 0]);
}

/** The target of a CONNECT request and where it ends, `null` until all of it has arrived. */
function readTarget(data: Buffer): { host: string; port: number; end: number } | null | 'bad' {
	const type = data[3];
	const start = 4;
	let length: number;
	let host: (from: number) => string;
	if (type === 1) {
		length = 4;
		host = (from) => data.subarray(from, from + 4).join('.');
	} else if (type === 3) {
		if (data.length < start + 1) return null;
		length = data[start] + 1;
		host = (from) => data.toString('latin1', from + 1, from + length);
	} else if (type === 4) {
		length = 16;
		host = (from) =>
			Array.from({ length: 8 }, (_, i) => data.readUInt16BE(from + i * 2).toString(16)).join(':');
	} else {
		return 'bad';
	}
	const end = start + length + 2;
	if (data.length < end) return null;
	return { host: host(start), port: data.readUInt16BE(end - 2), end };
}

/**
 * Answer one SOCKS5 connection, without authentication and for CONNECT only, which is all a
 * browser asks for. Names are handed to `dial` as they came, so the far machine resolves them.
 */
export function serveSocks5(
	client: Socket,
	dial: (host: string, port: number) => Promise<Duplex>
): void {
	let pending = Buffer.alloc(0);
	let greeted = false;
	const timer = setTimeout(() => client.destroy(), HANDSHAKE_TIMEOUT_MS);
	timer.unref?.();
	const finish = () => {
		clearTimeout(timer);
		client.removeListener('data', onData);
	};
	const refuse = (frame: Buffer) => {
		finish();
		client.end(frame);
	};
	const onData = (chunk: Buffer) => {
		pending = Buffer.concat([pending, chunk]);
		if (!greeted) {
			if (pending.length < 2 || pending.length < 2 + pending[1]) return;
			const methods = pending.subarray(2, 2 + pending[1]);
			if (pending[0] !== SOCKS_VERSION || !methods.includes(NO_AUTH)) {
				refuse(Buffer.from([SOCKS_VERSION, NO_ACCEPTABLE_METHOD]));
				return;
			}
			pending = pending.subarray(2 + pending[1]);
			greeted = true;
			client.write(Buffer.from([SOCKS_VERSION, NO_AUTH]));
		}
		if (pending.length < 4) return;
		if (pending[0] !== SOCKS_VERSION || pending[1] !== CONNECT) {
			refuse(replyFrame(SOCKS_REPLY.commandNotSupported));
			return;
		}
		const target = readTarget(pending);
		if (target === null) return;
		if (target === 'bad') {
			refuse(replyFrame(SOCKS_REPLY.addressNotSupported));
			return;
		}
		finish();
		client.pause();
		const rest = pending.subarray(target.end);
		dial(target.host, target.port).then(
			(upstream) => {
				if (client.destroyed) {
					upstream.destroy();
					return;
				}
				client.write(replyFrame(SOCKS_REPLY.ok));
				if (rest.length) upstream.write(rest);
				splice(client, upstream);
			},
			(error: unknown) => {
				client.end(replyFrame(error instanceof SocksDialError ? error.reply : SOCKS_REPLY.failed));
			}
		);
	};
	client.on('data', onData);
	client.once('close', () => clearTimeout(timer));
}
