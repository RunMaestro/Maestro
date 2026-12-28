import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
const fixture = vi.hoisted(() => ({ status: '', address: '100.64.0.10' }));
vi.mock('../../../main/lite/discovery/tailscale', () => ({
	readTailscaleStatus: vi.fn(async () => fixture.status),
}));
vi.mock('node:os', async (original) => ({
	...(await original<typeof import('node:os')>()),
	networkInterfaces: () => ({ tail: [{ address: fixture.address }] }),
}));
vi.mock('node:fs/promises', async (original) => {
	const fs = await original<typeof import('node:fs/promises')>();
	return { ...fs, rename: vi.fn(fs.rename) };
});
import { parseTailnetState, readTailnet, tailnetDestination } from '../../../main/lite/tailnet';
import { directTailnetOrigin } from '../../../main/lite/tailnet-origin';
import { DirectTailnetHost } from '../../../main/lite/pairing/direct-tailnet';
import { PairedDevices } from '../../../main/lite/pairing/paired-devices';
import { readTailscaleStatus } from '../../../main/lite/discovery/tailscale';
let directory: string;
const hosts: DirectTailnetHost[] = [];
const state = (changes: Record<string, unknown> = {}) =>
	JSON.stringify({
		BackendState: 'Running',
		Self: { ID: 'host-node', Online: true, TailscaleIPs: ['100.64.0.10'] },
		CurrentTailnet: { MagicDNSSuffix: 'synthetic.ts.net' },
		Peer: {
			client: {
				ID: 'client-node',
				Online: true,
				DNSName: 'lite.synthetic.ts.net',
				TailscaleIPs: ['100.64.0.20'],
			},
		},
		...changes,
	});
beforeEach(async () => {
	directory = await mkdtemp(path.join(tmpdir(), 'maestro-direct-'));
	fixture.status = state();
	fixture.address = '100.64.0.10';
});
afterEach(async () => {
	for (const host of hosts.splice(0)) await host.close();
	await rm(directory, { recursive: true, force: true });
});
async function host() {
	const h = new DirectTailnetHost(
		directory,
		new PairedDevices(directory),
		'aster',
		'Aster',
		() => 56036
	);
	hosts.push(h);
	await h.initialize();
	return h;
}
describe('direct tailnet transport and consent', () => {
	it('keeps access disabled when an earlier enable check finishes after disable', async () => {
		const h = await host();
		await h.refresh();
		let finishCheck!: (value: string) => void;
		vi.mocked(readTailscaleStatus).mockImplementationOnce(
			() => new Promise((resolve) => (finishCheck = resolve))
		);
		const enabling = h.enable(true);
		await vi.waitFor(() => expect(finishCheck).toBeTypeOf('function'));
		const disabling = h.disable();
		finishCheck(state());
		await Promise.allSettled([enabling, disabling]);
		expect(h.state.enabled).toBe(false);
		expect(h.host).toBeUndefined();
		await h.close();
		expect((await host()).host).toBeUndefined();
	});
	it('persists disable after an in-flight consent write so restarting cannot reopen access', async () => {
		const h = await host();
		let finishWrite!: () => void;
		const persist = vi.mocked(rename).getMockImplementation()!;
		vi.mocked(rename).mockImplementationOnce(async (...args) => {
			await new Promise<void>((resolve) => (finishWrite = resolve));
			return persist(...args);
		});
		const enabling = h.enable(true);
		await vi.waitFor(() => expect(finishWrite).toBeTypeOf('function'));
		const disabling = h.disable();
		finishWrite();
		await Promise.allSettled([enabling, disabling]);
		expect(h.state.enabled).toBe(false);
		expect(h.host).toBeUndefined();
		expect(
			JSON.parse(await readFile(path.join(directory, 'lite-tailnet-access.json'), 'utf8')).enabled
		).toBe(false);
		await h.close();
		expect((await host()).host).toBeUndefined();
	});
	it.each(['none', 'disabled', 'enabled'])(
		'restores only acknowledged consent when shutdown cancels a saved enable (%s)',
		async (priorConsent) => {
			const h = await host();
			if (priorConsent !== 'none') {
				await h.enable(true);
				if (priorConsent === 'disabled') await h.disable();
				else {
					fixture.status = state({ BackendState: 'Stopped' });
					await h.refresh();
					fixture.status = state();
				}
			}
			let finishWrite!: () => void;
			const persist = vi.mocked(rename).getMockImplementation()!;
			vi.mocked(rename).mockImplementationOnce(async (...args) => {
				await persist(...args);
				await new Promise<void>((resolve) => (finishWrite = resolve));
			});
			const enabling = h.enable(true);
			const cancelled = expect(enabling).rejects.toThrow();
			await vi.waitFor(() => expect(finishWrite).toBeTypeOf('function'));
			const closing = h.close();
			finishWrite();
			await Promise.all([cancelled, closing]);
			const restored = await host();
			expect(restored.state.enabled).toBe(priorConsent === 'enabled');
			expect(
				restored.host?.isPublishedRequest('100.64.0.10:56036', '100.64.0.20', '100.64.0.10')
			).toBe(priorConsent === 'enabled' ? true : undefined);
		}
	);
	it('cancels a pending enable on shutdown while allowing a later explicit enable after disable', async () => {
		const h = await host();
		await h.refresh();
		let finishCheck!: (value: string) => void;
		vi.mocked(readTailscaleStatus).mockImplementationOnce(
			() => new Promise((resolve) => (finishCheck = resolve))
		);
		const enabling = h.enable(true);
		await vi.waitFor(() => expect(finishCheck).toBeTypeOf('function'));
		const closing = h.close();
		finishCheck(state());
		await Promise.allSettled([enabling, closing]);
		expect(h.state.enabled).toBe(false);
		expect(h.host).toBeUndefined();
		const restarted = await host();
		await Promise.all([restarted.disable(), restarted.enable(true)]);
		expect(restarted.state.enabled).toBe(true);
		expect(restarted.host).toBeDefined();
	});
	it.each([
		'http://127.0.0.1:56036',
		'http://192.168.1.2:56036',
		'http://100.128.0.1:56036',
		'http://host.synthetic.ts.net:56036',
		'http://100.64.0.1:80',
		'http://100.64.0.1:56036/secret',
		'http://user:pass@100.64.0.1:56036',
	])('rejects noncanonical or non-tailnet endpoint %s', (url) => {
		expect(() => directTailnetOrigin(url)).toThrow();
	});
	it('uses only current online daemon peers and an assigned local Tailscale interface', async () => {
		expect(
			await tailnetDestination('http://100.64.0.20:56036', new AbortController().signal)
		).toMatchObject({
			hostname: '100.64.0.20',
			localAddress: '100.64.0.10',
			peerId: 'client-node',
		});
		await expect(
			tailnetDestination('http://100.64.0.99:56036', new AbortController().signal)
		).rejects.toThrow('online peer');
		fixture.address = '192.0.2.10';
		await expect(readTailnet(new AbortController().signal)).rejects.toThrow('interface');
	});
	it('restores explicit consent and requires real socket endpoints, not forwarded aliases', async () => {
		const first = await host();
		await expect(first.enable(false)).rejects.toThrow();
		expect(first.host).toBeUndefined();
		await expect(
			readFile(path.join(directory, 'lite-tailnet-access.json'), 'utf8')
		).rejects.toMatchObject({ code: 'ENOENT' });
		await first.enable(true);
		expect(first.host?.isPublishedRequest('100.64.0.10:56036', '100.64.0.20', '100.64.0.10')).toBe(
			true
		);
		expect(first.host?.isPublishedRequest('100.64.0.10:56036', '192.0.2.20', '100.64.0.10')).toBe(
			false
		);
		expect(first.host?.isPublishedRequest('100.64.0.10:56036', '100.64.0.20', '127.0.0.1')).toBe(
			false
		);
		await first.close();
		const restored = await host();
		expect(
			restored.host?.discoveryMetadata('http://100.64.0.10:56036', '0.18.6-RC').instanceId
		).toBe('aster');
		await restored.disable();
		expect(restored.host).toBeUndefined();
		expect(
			JSON.parse(await readFile(path.join(directory, 'lite-tailnet-access.json'), 'utf8')).enabled
		).toBe(false);
		expect((await host()).host).toBeUndefined();
	});
	it('closes access on offline/device drift and recovers only the original consented network', async () => {
		const h = await host();
		await h.enable(true);
		fixture.status = state({ BackendState: 'Stopped' });
		await h.refresh();
		expect(h.host).toBeUndefined();
		fixture.status = state({
			Self: { ID: 'other-node', Online: true, TailscaleIPs: ['100.64.0.10'] },
		});
		await h.refresh();
		expect(h.host).toBeUndefined();
		fixture.status = state();
		await h.refresh();
		expect(h.host?.isPublishedRequest('100.64.0.10:56036', '100.64.0.20', '100.64.0.10')).toBe(
			true
		);
	});
	it('tolerates transient CLI hiccups while active and keeps host alive across onSystemResume', async () => {
		const h = await host();
		await h.enable(true);
		expect(h.host).toBeDefined();
		const transient = Object.assign(new Error('Tailscale service discovery could not complete'), {
			status: 'unavailable',
		});
		vi.mocked(readTailscaleStatus).mockRejectedValueOnce(transient);
		await h.refresh();
		expect(h.host).toBeDefined();
		vi.mocked(readTailscaleStatus).mockRejectedValueOnce(transient);
		await h.refresh();
		expect(h.host).toBeDefined();
		expect(h.isTemporarilyUnavailable()).toBe(true);
		// Third consecutive transient error closes access cleanly and is no longer marked transient.
		vi.mocked(readTailscaleStatus).mockRejectedValueOnce(transient);
		await h.refresh();
		expect(h.host).toBeUndefined();
		expect(h.isTemporarilyUnavailable()).toBe(false);
		// Recovers cleanly when daemon responds again.
		await h.refresh();
		expect(h.host).toBeDefined();
		expect(h.isTemporarilyUnavailable()).toBe(false);
	});
	it('returns unavailable for valid paired Tailscale peers missing from state.peers and revoked for invalid credentials', async () => {
		const devices = new PairedDevices(directory);
		const origin = 'http://100.64.0.10:56036';
		const cred = 'A'.repeat(43) + '.' + 'B'.repeat(43);
		await devices.add(cred, 'Laptop', 'aster-id', origin);
		const h = new DirectTailnetHost(
			directory,
			devices,
			'aster-id',
			'Aster',
			() => undefined,
			async () => async () => {}
		);
		hosts.push(h);
		await h.enable(true);
		// Known online peer with valid credential is admitted.
		expect(h.host!.admissionStatus(cred, '100.64.0.10:56036', '100.64.0.20', '100.64.0.10')).toBe(
			'admitted'
		);
		// Tailscale peer temporarily absent from state.peers with valid paired credential gets 'unavailable' (503/1012), not 'revoked'.
		expect(h.host!.admissionStatus(cred, '100.64.0.10:56036', '100.64.0.99', '100.64.0.10')).toBe(
			'unavailable'
		);
		// Invalid or revoked credential on the same missing peer still gets 'revoked' (403/4403).
		expect(
			h.host!.admissionStatus(
				'X'.repeat(43) + '.' + 'Y'.repeat(43),
				'100.64.0.10:56036',
				'100.64.0.99',
				'100.64.0.10'
			)
		).toBe('revoked');
		// Non-tailnet IP always gets 'revoked'.
		expect(h.host!.admissionStatus(cred, '100.64.0.10:56036', '192.0.2.20', '100.64.0.10')).toBe(
			'revoked'
		);
	});
	it('tolerates Tailscale Starting / not-running and offline CLI errors during the wake resume grace window', async () => {
		const h = new DirectTailnetHost(
			directory,
			new PairedDevices(directory),
			'aster-id',
			'Aster',
			() => undefined,
			async () => async () => {}
		);
		hosts.push(h);
		await h.enable(true);
		expect(h.host).toBeDefined();
		h.onSystemSuspend();
		const startingStatus = JSON.stringify({
			BackendState: 'Starting',
			Self: { ID: 'self-id', DNSName: 'aster.synthetic.ts.net.', TailscaleIPs: ['100.64.0.10'] },
			CurrentTailnet: { MagicDNSSuffix: 'synthetic.ts.net' },
			Peer: {},
		});
		vi.mocked(readTailscaleStatus).mockResolvedValueOnce(startingStatus);
		h.onSystemResume();
		await h.refresh();
		// Kept alive during wake grace instead of tearing down active sockets immediately.
		expect(h.host).toBeDefined();
		expect(h.isTemporarilyUnavailable()).toBe(true);

		const offlineDuringWake = Object.assign(
			new Error('Existing Tailscale client is offline or requires login'),
			{ status: 'offline' }
		);
		vi.mocked(readTailscaleStatus).mockRejectedValueOnce(offlineDuringWake);
		await h.refresh();
		expect(h.host).toBeDefined();
		expect(h.isTemporarilyUnavailable()).toBe(true);
	});
	it('sanitizes non-JSON Tailscale stdout, tolerates it transiently while active, and accepts mixed-case .ts.net suffixes', async () => {
		expect(() =>
			parseTailnetState('The Tailscale GUI failed to start: Cannot run Tailscale GUI.')
		).toThrow('Tailscale returned an unexpected response. Open Tailscale and try again.');
		let caught: unknown;
		try {
			parseTailnetState('The Tailscale GUI failed to start: secret output');
		} catch (error) {
			caught = error;
		}
		expect(caught).toMatchObject({ status: 'unavailable' });
		expect((caught as Error).message).not.toContain('Unexpected token');
		expect((caught as Error).message).not.toContain('secret output');

		const mixedCase = parseTailnetState(
			state({ CurrentTailnet: { MagicDNSSuffix: 'SYNTHETIC.TS.NET' } })
		);
		expect(mixedCase.peers.has('100.64.0.20')).toBe(true);

		const h = await host();
		await h.enable(true);
		expect(h.host).toBeDefined();
		vi.mocked(readTailscaleStatus).mockResolvedValueOnce('The Tailscale GUI failed to start');
		await h.refresh();
		expect(h.host).toBeDefined();
		expect(h.isTemporarilyUnavailable()).toBe(true);
	});
	it('falls back to the next Maestro port in 56036-56039 on EADDRINUSE so multiple instances coexist', async () => {
		const listen = vi.fn(async (_address: string, port?: number) => {
			if ((port ?? 56036) === 56036) {
				const err = Object.assign(new Error('Port 56036 in use'), { code: 'EADDRINUSE' });
				throw err;
			}
			return async () => {};
		});
		const h = new DirectTailnetHost(
			directory,
			new PairedDevices(directory),
			'dev-id',
			'Aster (Dev)',
			() => undefined,
			listen
		);
		hosts.push(h);
		await h.enable(true);
		expect(h.state.ready).toBe(true);
		expect(h.state.origin).toBe('http://100.64.0.10:56037');
		expect(h.host?.isPublishedRequest('100.64.0.10:56037', '100.64.0.20', '100.64.0.10')).toBe(
			true
		);
		expect(h.host?.isPublishedRequest('100.64.0.10:56036', '100.64.0.20', '100.64.0.10')).toBe(
			false
		);
	});
	it('reports temporarily unavailable (503) and triggers refresh when snapshot goes stale after a >60s blackout', async () => {
		const h = await host();
		await h.enable(true);
		expect(h.host).toBeDefined();
		const realNow = Date.now;
		const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow() + 75_000);
		try {
			// Snapshot is >60s stale without onSystemResume firing: host getter denies admission,
			// but isTemporarilyUnavailable() returns true (503) instead of false (403 revocation)
			// and immediately kicks off a refresh.
			expect(h.host).toBeUndefined();
			expect(h.isTemporarilyUnavailable()).toBe(true);
		} finally {
			nowSpy.mockRestore();
		}
		await vi.waitFor(() => expect(h.host).toBeDefined());
		expect(h.isTemporarilyUnavailable()).toBe(false);
	});
});
