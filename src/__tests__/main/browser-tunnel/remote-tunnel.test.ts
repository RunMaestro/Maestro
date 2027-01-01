/** The SSH tunnel's local end: what it passes on to the `ssh -D` port, and what it holds back. */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { once } from 'node:events';
import { openLocalProxy, type LocalProxy } from '../../../main/browser-tunnel/local-proxy';
import { sshRemoteTunnel } from '../../../main/browser-tunnel/remote-tunnel';
import type {
	SshForwardLease,
	SshSocksEndpoint,
} from '../../../shared/maestro-lib/client/ssh-forward';

const GREETING = Buffer.from([5, 1, 0]);
let ssh: Server;
let received: Buffer;
let proxy: LocalProxy;

beforeEach(async () => {
	received = Buffer.alloc(0);
	// Stands in for `ssh -D`: accepts the greeting, then answers the request and echoes.
	ssh = createServer((socket) => {
		socket.on('error', () => {});
		socket.on('data', (chunk) => {
			received = Buffer.concat([received, chunk]);
			socket.write(chunk.equals(GREETING) ? Buffer.from([5, 0]) : Buffer.from('ok'));
		});
	});
	ssh.listen(0, '127.0.0.1');
	await once(ssh, 'listening');
	const { port } = ssh.address() as AddressInfo;
	const tunnel = sshRemoteTunnel({
		state: () => ({ status: 'up', endpoint: { port } }),
	} as unknown as SshForwardLease<SshSocksEndpoint>);
	proxy = await openLocalProxy((client) => tunnel.handle(client));
});
afterEach(async () => {
	await proxy.close();
	ssh.close();
});

function request(host: string): Buffer {
	const name = Buffer.from(host);
	return Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([0, 80])]);
}

/** Send a request in pieces of `size`, and answer what came back: `ok`, or `closed`. */
async function ask(frame: Buffer, size = frame.length): Promise<string> {
	const client = connect(proxy.port, '127.0.0.1');
	client.on('error', () => {});
	client.write(GREETING);
	await once(client, 'data');
	const answer = Promise.race([
		once(client, 'data').then(([data]) => String(data)),
		once(client, 'close').then(() => 'closed'),
	]);
	for (let at = 0; at < frame.length; at += size) {
		client.write(frame.subarray(at, at + size));
		await new Promise((resolve) => setImmediate(resolve));
	}
	const result = await answer;
	client.destroy();
	return result.slice(0, 2) === 'ok' ? 'ok' : result;
}

describe('sshRemoteTunnel', () => {
	it('passes a request on unchanged, whole or in pieces', async () => {
		const frame = request('localhost');
		expect(await ask(frame)).toBe('ok');
		expect(received).toEqual(Buffer.concat([GREETING, frame]));
		expect(await ask(frame, 3)).toBe('ok');
		expect(received).toEqual(Buffer.concat([GREETING, frame, GREETING, frame]));
	});

	it('keeps a literal link-local or metadata target from ssh, in every address form', async () => {
		const mapped = Buffer.alloc(16);
		mapped.set([0xff, 0xff, 169, 254, 169, 254], 10);
		const frames = [
			request('169.254.169.254'),
			request('fd00:ec2::254'),
			Buffer.from([5, 1, 0, 1, 169, 254, 169, 254, 0, 80]),
			Buffer.concat([Buffer.from([5, 1, 0, 4]), mapped, Buffer.from([0, 80])]),
		];
		for (const frame of frames) {
			received = Buffer.alloc(0);
			expect(await ask(frame, 4)).toBe('closed');
			expect(received).toEqual(GREETING);
		}
	});
});
