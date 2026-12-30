/**
 * HTTPS on the web interface, over real sockets: the certificate, the listener
 * and the shared routes only mean something together.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { get } from 'node:https';
import { createServer, type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { WebServer } from '../../../main/web-server/WebServer';
import { loadWebCertificate } from '../../../main/web-server/https-certificate';
import {
	setWebUserStoreForTests,
	WebUserStore,
} from '../../../main/web-server/auth/web-user-store';
import { WEB_HTTPS_CERTIFICATE_ROUTE } from '../../../shared/webHttps';

const isolated = vi.hoisted(() => ({ directory: '' }));
vi.mock('electron', () => ({
	app: { getPath: () => isolated.directory, getVersion: () => '0.0.0-test' },
}));
vi.mock('../../../main/web-server/handlers/bridgeHandlers', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/web-server/handlers/bridgeHandlers')>()),
	installWebContentsBridgeHook: vi.fn(),
}));

beforeEach(() => {
	isolated.directory = mkdtempSync(path.join(os.tmpdir(), 'maestro-web-https-'));
	setWebUserStoreForTests(new WebUserStore(path.join(isolated.directory, 'web-users.json')));
});
afterEach(() => {
	setWebUserStoreForTests(null);
	rmSync(isolated.directory, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
	const probe = createServer();
	await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
	const { port } = probe.address() as AddressInfo;
	await new Promise((resolve) => probe.close(resolve));
	return port;
}

/** A GET that trusts `ca` alone and checks the address, as a browser would. */
function fetchTls(url: string, ca: string): Promise<{ status?: number; body: string }> {
	return new Promise((resolve, reject) => {
		get(url, { ca, agent: false }, (res) => {
			let body = '';
			res.on('data', (chunk) => (body += chunk));
			res.on('end', () => resolve({ status: res.statusCode, body }));
		}).on('error', reject);
	});
}

describe('loadWebCertificate', () => {
	const load = (address: string) => loadWebCertificate(address, isolated.directory);

	it('keeps one certificate while the address is known, and earlier addresses after a move', () => {
		const home = load('192.168.1.5');
		expect(load('192.168.1.5').fingerprint).toBe(home.fingerprint);

		const office = load('10.0.0.7');
		expect(office.fingerprint).not.toBe(home.fingerprint);
		const certificate = new X509Certificate(office.cert);
		expect(certificate.checkIP('192.168.1.5')).toBe('192.168.1.5');
		expect(certificate.checkIP('10.0.0.7')).toBe('10.0.0.7');
		expect(certificate.checkIP('8.8.8.8')).toBeUndefined();
		// Back home: nothing to accept again.
		expect(load('192.168.1.5').fingerprint).toBe(office.fingerprint);
	});

	it('stays under the 825 days Apple allows and is renewed before it ends', () => {
		vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-01T00:00:00Z') });
		try {
			const first = load('192.168.1.5');
			const { validFrom, validTo } = new X509Certificate(first.cert);
			expect((Date.parse(validTo) - Date.parse(validFrom)) / 86_400_000).toBeLessThan(825);

			vi.setSystemTime(Date.parse(validTo) - 86_400_000);
			expect(load('192.168.1.5').fingerprint).not.toBe(first.fingerprint);
		} finally {
			vi.useRealTimers();
		}
	});

	it.skipIf(process.platform === 'win32')('keeps the key readable by the user alone', () => {
		load('192.168.1.5');
		const mode = statSync(path.join(isolated.directory, 'web-https-key.pem')).mode;
		expect(mode & 0o777).toBe(0o600);
	});
});

describe('WebServer HTTPS', () => {
	it('serves the same routes and WebSocket over TLS, and stops without touching HTTP', async () => {
		const server = new WebServer(0);
		try {
			const { url } = await server.start();
			const port = await freePort();
			await server.startHttps(port);
			const ca = readFileSync(server.getHttps()!.certificatePath, 'utf8');
			const base = `https://127.0.0.1:${port}/${server.getSecurityToken()}`;

			const download = await fetchTls(`${base}/${WEB_HTTPS_CERTIFICATE_ROUTE}`, ca);
			expect(download).toEqual({ status: 200, body: ca });

			const socket = new WebSocket(`${base.replace('https', 'wss')}/ws`, {
				ca,
				origin: `https://127.0.0.1:${port}`,
			});
			const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
			await new Promise<void>((resolve, reject) => {
				socket.once('open', () => resolve());
				socket.once('error', reject);
			});

			await server.stopHttps();
			await closed;
			await expect(fetchTls(base, ca)).rejects.toThrow();
			// HTTP still answers; without the listener there is no certificate to hand out.
			const overHttp = await fetch(`${url}/${WEB_HTTPS_CERTIFICATE_ROUTE}`);
			expect(overHttp.status).toBe(404);
		} finally {
			await server.stop();
		}
	});

	it('keeps the working listener when the new port is in use', async () => {
		const server = new WebServer(0);
		const blocker = createServer();
		await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
		try {
			await server.start();
			const port = await freePort();
			await server.startHttps(port);
			await expect(
				server.startHttps((blocker.address() as AddressInfo).port)
			).rejects.toMatchObject({ code: 'EADDRINUSE' });
			expect(server.getHttps()?.port).toBe(port);
		} finally {
			blocker.close();
			await server.stop();
		}
	});
});
