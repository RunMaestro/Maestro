// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { PairingHost } from '../../../../main/lite/pairing/host';
import { PairingClient } from '../../../../main/lite/pairing/client';
import { PairedDevices } from '../../../../main/lite/pairing/paired-devices';
import { registerPairingRoutes } from '../../../../main/lite/pairing/routes';
import {
	PAIR_PATH,
	PROTOCOL,
	SCOPE,
	identifiers,
	type Challenge,
	type PairingTransport,
	type Route,
} from '../../../../main/lite/pairing/protocol';

const ORIGIN = 'https://station.synthetic.ts.net';
const ROUTE: Route = { endpoint: ORIGIN, source: 'tailscale' };

function createHttpTransport(server: FastifyInstance, route: Route): PairingTransport {
	const hostHeader = new URL(route.endpoint).host;
	return {
		async call<T>(operation: string, payload: unknown): Promise<T> {
			const response = await server.inject({
				method: 'POST',
				url: `${PAIR_PATH}/${operation}`,
				headers: {
					host: hostHeader,
					origin: route.endpoint,
				},
				payload: { route, payload },
			});
			const body = response.json();
			if (response.statusCode >= 400) {
				throw new Error(
					typeof body?.error === 'string' ? body.error : `http-${response.statusCode}`
				);
			}
			return body as T;
		},
	};
}

describe('Federation pairing purpose grant', () => {
	let directory: string;
	const servers: FastifyInstance[] = [];

	beforeEach(() => {
		directory = mkdtempSync(path.join(tmpdir(), 'maestro-fed-grant-'));
	});

	afterEach(async () => {
		await Promise.all(servers.splice(0).map((s) => s.close()));
		rmSync(directory, { recursive: true, force: true });
	});

	it('keeps identifiers() 100% wire-compatible for Lite clients and binds federation purpose when set', () => {
		const base: Challenge = {
			protocol: PROTOCOL,
			hostKey: 'host-key',
			epoch: 'E'.repeat(43),
			instanceId: 'inst-1',
			scope: SCOPE,
			endpoint: ORIGIN,
			source: 'tailscale',
			requestId: 'R'.repeat(43),
			clientNonce: 'C'.repeat(43),
			hostNonce: 'H'.repeat(43),
			clientName: 'Desk',
			issuedAt: 1_000,
			expiresAt: 61_000,
		};

		const liteDefault = identifiers(base);
		const liteExplicit = identifiers({ ...base, purpose: 'lite' });
		const federation = identifiers({ ...base, purpose: 'federation' });

		expect(liteDefault.client).toBe(
			JSON.stringify([PROTOCOL, base.requestId, base.clientNonce, base.clientName])
		);
		expect(liteExplicit.client).toBe(liteDefault.client);
		expect(federation.client).toBe(
			JSON.stringify([PROTOCOL, base.requestId, base.clientNonce, base.clientName, 'federation'])
		);
		expect(federation.client).not.toBe(liteDefault.client);
	});

	it('completes full OPAQUE pairing with purpose: federation over HTTP routes and persists the grant', async () => {
		const devices = new PairedDevices(directory);
		const host = await PairingHost.create(
			'Workstation',
			'inst-station',
			[ORIGIN],
			Date.now,
			false,
			devices
		);
		const server = Fastify();
		servers.push(server);
		registerPairingRoutes(
			server,
			() => host,
			() => true,
			'1.0.0'
		);
		await server.ready();

		const client = new PairingClient(
			createHttpTransport(server, ROUTE),
			ROUTE,
			'Hub Laptop',
			Date.now,
			'federation'
		);
		await client.begin('inst-station');

		const requests = host.localRequests();
		expect(requests).toHaveLength(1);
		expect(requests[0].purpose).toBe('federation');

		host.approvePin(requests[0].requestId);
		const pin = host.localRequests()[0].pin!;
		await client.poll();
		await client.submit(pin);

		host.confirm(requests[0].requestId);
		await client.poll();
		await client.read();

		const credential = client.connectionAdmission();
		const resolved = host.resolveDevice(credential, new URL(ORIGIN).host);
		expect(resolved?.name).toBe('Hub Laptop');
		expect(resolved?.purpose).toBe('federation');

		// Verify purpose survives disk reload.
		const reloaded = new PairedDevices(directory);
		await reloaded.load();
		const reloadedDevice = reloaded.resolve(credential, 'inst-station', ORIGIN);
		expect(reloadedDevice?.purpose).toBe('federation');
	});

	it('preserves default Lite pairing without purpose and never promotes it to federation', async () => {
		const devices = new PairedDevices(directory);
		const host = await PairingHost.create(
			'Workstation',
			'inst-station',
			[ORIGIN],
			Date.now,
			false,
			devices
		);
		const server = Fastify();
		servers.push(server);
		registerPairingRoutes(
			server,
			() => host,
			() => true,
			'1.0.0'
		);
		await server.ready();

		const client = new PairingClient(createHttpTransport(server, ROUTE), ROUTE, 'Phone Lite');
		await client.begin('inst-station');

		const requests = host.localRequests();
		expect(requests).toHaveLength(1);
		expect(requests[0].purpose).toBeUndefined();

		host.approvePin(requests[0].requestId);
		const pin = host.localRequests()[0].pin!;
		await client.poll();
		await client.submit(pin);

		host.confirm(requests[0].requestId);
		await client.poll();
		await client.read();

		const credential = client.connectionAdmission();
		const resolved = host.resolveDevice(credential, new URL(ORIGIN).host);
		expect(resolved?.name).toBe('Phone Lite');
		expect(resolved?.purpose).toBeUndefined();
	});

	it('rejects a challenge whose purpose does not match the client requested purpose', async () => {
		const host = await PairingHost.create('Workstation', 'inst-station', [ORIGIN]);
		const server = Fastify();
		servers.push(server);
		registerPairingRoutes(
			server,
			() => host,
			() => true,
			'1.0.0'
		);
		await server.ready();

		const baseTransport = createHttpTransport(server, ROUTE);

		// Case 1: Federation client receives a challenge stripped of purpose (e.g. older host or MITM downgrade).
		const strippedTransport: PairingTransport = {
			async call<T>(operation: string, payload: unknown, signal?: AbortSignal): Promise<T> {
				const result = await baseTransport.call<T>(operation, payload, signal);
				if (operation === 'begin' && result && typeof result === 'object') {
					const { purpose: _purpose, ...rest } = result as Record<string, unknown>;
					return rest as T;
				}
				return result;
			},
		};
		const fedClient = new PairingClient(strippedTransport, ROUTE, 'Hub', Date.now, 'federation');
		await expect(fedClient.begin('inst-station')).rejects.toThrow('channel-mismatch');

		// Case 2: Lite client receives a challenge tampered with purpose: federation.
		const upgradedTransport: PairingTransport = {
			async call<T>(operation: string, payload: unknown, signal?: AbortSignal): Promise<T> {
				const result = await baseTransport.call<T>(operation, payload, signal);
				if (operation === 'begin' && result && typeof result === 'object') {
					return { ...(result as Record<string, unknown>), purpose: 'federation' } as T;
				}
				return result;
			},
		};
		const liteClient = new PairingClient(upgradedTransport, ROUTE, 'Lite');
		await expect(liteClient.begin('inst-station')).rejects.toThrow('channel-mismatch');
	});

	it('validates persisted purpose values when loading PairedDevices from disk', async () => {
		const devices = new PairedDevices(directory);
		const cred = 'A'.repeat(43) + '.' + 'B'.repeat(43);
		await devices.add(cred, 'Hub', 'inst-station', ORIGIN, 'federation');

		const filePath = path.join(directory, 'lite-paired-devices.json');
		const rows = JSON.parse(readFileSync(filePath, 'utf8')) as Array<Record<string, unknown>>;
		expect(rows[0].purpose).toBe('federation');

		// Corrupt purpose on disk and verify registry rejects it fail-closed.
		rows[0].purpose = 'admin';
		writeFileSync(filePath, JSON.stringify(rows), 'utf8');

		const corrupted = new PairedDevices(directory);
		await expect(corrupted.load()).rejects.toThrow('Paired device registry is invalid.');
	});
});
