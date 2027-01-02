import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rename } from 'node:fs/promises';
const protection = vi.hoisted(() => ({ available: true }));
vi.mock('electron', async () => {
	const { createCipheriv, createDecipheriv } = await import('node:crypto');
	const key = Buffer.alloc(32, 7),
		iv = Buffer.alloc(12, 8);
	return {
		safeStorage: {
			isEncryptionAvailable: () => protection.available,
			getSelectedStorageBackend: () => 'secret_service',
			encryptString: (text: string) => {
				const c = createCipheriv('aes-256-gcm', key, iv);
				const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
				return Buffer.concat([c.getAuthTag(), body]);
			},
			decryptString: (bytes: Buffer) => {
				const d = createDecipheriv('aes-256-gcm', key, iv);
				d.setAuthTag(bytes.subarray(0, 16));
				return Buffer.concat([d.update(bytes.subarray(16)), d.final()]).toString('utf8');
			},
		},
	};
});
vi.mock('node:fs/promises', async (original) => {
	const fs = await original<typeof import('node:fs/promises')>();
	return { ...fs, rename: vi.fn(fs.rename) };
});
import { DeviceCredentials } from '../../../main/lite/device-credentials';
import { PairedDevices } from '../../../main/lite/pairing/paired-devices';
let directory: string;
const origin = 'https://aster.synthetic.ts.net',
	first = 'A'.repeat(43) + '.' + 'B'.repeat(43),
	second = 'C'.repeat(43) + '.' + 'D'.repeat(43);
beforeEach(() => {
	directory = mkdtempSync(path.join(tmpdir(), 'lite-credential-'));
	protection.available = true;
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));
describe('OS-protected paired device persistence', () => {
	it('does not roll back a newer successful save when an earlier concurrent write fails', async () => {
		const store = new DeviceCredentials(directory);
		await store.get('aster-id', origin);
		vi.mocked(rename).mockRejectedValueOnce(new Error('Synthetic disk failure'));
		const results = await Promise.allSettled([
			store.save('aster-id', origin, first),
			store.save('aster-id', origin, second),
		]);
		expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled']);
		expect(await store.get('aster-id', origin)).toBe(second);
		expect(await new DeviceCredentials(directory).get('aster-id', origin)).toBe(second);
	});
	it('restores only the same host/origin and forgets without deleting a newer credential', async () => {
		const store = new DeviceCredentials(directory);
		await store.save('aster-id', origin, first);
		const disk = readFileSync(path.join(directory, 'lite-device-credentials.json'), 'utf8');
		expect(disk).not.toContain(first);
		expect(disk).not.toContain('B'.repeat(43));
		const restarted = new DeviceCredentials(directory);
		expect(await restarted.get('aster-id', origin)).toBe(first);
		await expect(restarted.get('changed-id', origin)).rejects.toThrow('identity changed');
		expect(await restarted.get('aster-id', 'https://different.synthetic.ts.net')).toBeUndefined();
		await restarted.save('aster-id', origin, second);
		await restarted.forget(origin, first);
		expect(await restarted.get('aster-id', origin)).toBe(second);
		await restarted.forget(origin);
		expect(await new DeviceCredentials(directory).get('aster-id', origin)).toBeUndefined();
	});
	it('refuses pairing storage when OS protection is unavailable, without a plaintext fallback', async () => {
		protection.available = false;
		const store = new DeviceCredentials(directory);
		await expect(store.get('aster-id', origin)).rejects.toThrow('credential store');
		await expect(store.save('aster-id', origin, first)).rejects.toThrow('credential store');
		expect(existsSync(path.join(directory, 'lite-device-credentials.json'))).toBe(false);
	});
	it('pins direct credentials to the locally authenticated Tailscale node identity', async () => {
		const store = new DeviceCredentials(directory),
			direct = 'http://100.64.0.10:56036';
		await store.save('aster-id', direct, first, 'host-node');
		const restarted = new DeviceCredentials(directory);
		expect(await restarted.get('aster-id', direct, 'host-node')).toBe(first);
		await expect(restarted.get('aster-id', direct, 'replacement-node')).rejects.toThrow('identity');
		await expect(restarted.get('aster-id', direct)).rejects.toThrow('node identity');
	});
	it('restores LAN pairing without Tailscale and keeps its credential encrypted and tied to host identity', async () => {
		const store = new DeviceCredentials(directory),
			lan = 'http://192.168.1.10:56036';
		await store.save('aster-id', lan, first);
		expect(
			readFileSync(path.join(directory, 'lite-device-credentials.json'), 'utf8')
		).not.toContain(first);
		const restarted = new DeviceCredentials(directory);
		expect(await restarted.get('aster-id', lan)).toBe(first);
		await expect(restarted.get('replacement-host', lan)).rejects.toThrow('identity changed');
		expect(await restarted.get('aster-id', 'http://192.168.1.11:56036')).toBeUndefined();
		await restarted.forget(lan);
		expect(await new DeviceCredentials(directory).get('aster-id', lan)).toBeUndefined();
	});
	it('isolates lite and federation credentials for the same host and origin', async () => {
		const store = new DeviceCredentials(directory);
		await store.save('aster-id', origin, first, undefined, 'lite');
		expect(await store.get('aster-id', origin, undefined, 'lite')).toBe(first);
		expect(await store.get('aster-id', origin, undefined, 'federation')).toBeUndefined();

		await store.save('aster-id', origin, second, undefined, 'federation');
		const restarted = new DeviceCredentials(directory);
		expect(await restarted.get('aster-id', origin, undefined, 'lite')).toBe(first);
		expect(await restarted.get('aster-id', origin, undefined, 'federation')).toBe(second);

		// Omitted purpose in forget() defaults to 'lite' and preserves the federation credential.
		await restarted.forget(origin);
		expect(await restarted.get('aster-id', origin, undefined, 'lite')).toBeUndefined();
		expect(await restarted.get('aster-id', origin, undefined, 'federation')).toBe(second);

		// Re-save lite, then forget federation explicitly -> preserves lite credential.
		await restarted.save('aster-id', origin, first, undefined, 'lite');
		await restarted.forget(origin, undefined, 'federation');
		expect(await restarted.get('aster-id', origin, undefined, 'federation')).toBeUndefined();
		expect(await restarted.get('aster-id', origin, undefined, 'lite')).toBe(first);
	});
});
describe('host paired device persistence', () => {
	it('revokes live access immediately while waiting for another pairing write', async () => {
		const store = new PairedDevices(directory);
		await store.add(first, 'First device', 'aster-id', origin);
		let finishWrite!: () => void;
		const persist = vi.mocked(rename).getMockImplementation()!;
		vi.mocked(rename).mockImplementationOnce(async (...args) => {
			await new Promise<void>((resolve) => (finishWrite = resolve));
			return persist(...args);
		});
		const adding = store.add(second, 'Second device', 'aster-id', origin);
		await vi.waitFor(() => expect(finishWrite).toBeTypeOf('function'));
		const revoking = store.revoke(first.split('.')[0]);
		expect(store.resolve(first, 'aster-id', origin)).toBeUndefined();
		finishWrite();
		await Promise.all([adding, revoking]);
		const restarted = new PairedDevices(directory);
		await restarted.load();
		expect(restarted.resolve(first, 'aster-id', origin)).toBeUndefined();
		expect(restarted.resolve(second, 'aster-id', origin)?.name).toBe('Second device');
	});
	it('does not persist a failed pairing through a later concurrent successful write', async () => {
		const store = new PairedDevices(directory);
		await store.load();
		vi.mocked(rename).mockRejectedValueOnce(new Error('Synthetic disk failure'));
		const results = await Promise.allSettled([
			store.add(first, 'First device', 'aster-id', origin),
			store.add(second, 'Second device', 'aster-id', origin),
		]);
		expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled']);
		expect(store.resolve(first, 'aster-id', origin)).toBeUndefined();
		const restarted = new PairedDevices(directory);
		await restarted.load();
		expect(restarted.resolve(first, 'aster-id', origin)).toBeUndefined();
		expect(restarted.resolve(second, 'aster-id', origin)?.name).toBe('Second device');
	});
	it('allows the network to a new Federation pairing only, and never to one made before', async () => {
		const store = new PairedDevices(directory);
		await store.add(first, 'Laptop', 'aster-id', origin, 'federation');
		await store.add(second, 'Phone', 'aster-id', origin, 'lite');
		expect(store.resolve(first, 'aster-id', origin)?.networkAccess).toBe(true);
		const phone = store.resolve(second, 'aster-id', origin)!;
		expect(phone.networkAccess).toBeUndefined();
		await expect(store.setNetworkAccess(phone.id, true)).rejects.toThrow('No such paired');

		const file = path.join(directory, 'lite-paired-devices.json');
		const rows = JSON.parse(readFileSync(file, 'utf8')) as { networkAccess?: boolean }[];
		for (const row of rows) delete row.networkAccess;
		writeFileSync(file, JSON.stringify(rows));
		const updated = new PairedDevices(directory);
		await updated.load();
		const laptop = updated.resolve(first, 'aster-id', origin)!;
		expect(laptop.networkAccess).toBeUndefined();

		await updated.setNetworkAccess(laptop.id, true);
		const restarted = new PairedDevices(directory);
		await restarted.load();
		expect(restarted.resolve(first, 'aster-id', origin)?.networkAccess).toBe(true);
	});
	it('ends network access before the change is on disk, and takes back a yes that did not save', async () => {
		const store = new PairedDevices(directory);
		await store.add(first, 'Laptop', 'aster-id', origin, 'federation');
		const id = first.split('.')[0];
		const access = () => store.resolve(first, 'aster-id', origin)?.networkAccess;
		const reduced = vi.fn(() => expect(access()).toBe(false));
		store.onReduced(reduced);
		const turningOff = store.setNetworkAccess(id, false);
		expect(reduced).toHaveBeenCalledTimes(1);
		await turningOff;

		vi.mocked(rename).mockRejectedValueOnce(new Error('Synthetic disk failure'));
		await expect(store.setNetworkAccess(id, true)).rejects.toThrow('Synthetic disk failure');
		expect(access()).toBe(false);
	});
	it('never links agents by pairing, and keeps the answer the owner gave', async () => {
		const store = new PairedDevices(directory);
		await store.add(first, 'Laptop', 'aster-id', origin, 'federation');
		await store.add(second, 'Phone', 'aster-id', origin, 'lite');
		const id = first.split('.')[0];
		const linked = (from: PairedDevices) => from.resolve(first, 'aster-id', origin)?.agentLink;
		expect(linked(store)).toBeUndefined();
		await expect(store.setAgentLink(second.split('.')[0], true)).rejects.toThrow('No such paired');

		await store.setAgentLink(id, true);
		const restarted = new PairedDevices(directory);
		await restarted.load();
		expect(linked(restarted)).toBe(true);

		const turningOff = restarted.setAgentLink(id, false);
		expect(linked(restarted)).toBe(false);
		await turningOff;
	});
});
