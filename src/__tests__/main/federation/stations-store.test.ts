import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createFederationStationsStore,
	getFederationStationsStore,
	setFederationStationsStoreForTests,
	type LinkedStationRecord,
} from '../../../main/federation/stations-store';

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-stations-store-'));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	setFederationStationsStoreForTests(null);
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe('FederationStationsStore', () => {
	it('persists linked stations to federation-stations.json across restarts', async () => {
		const dir = makeTempDir();
		let tick = 1000;
		const store1 = createFederationStationsStore({ userDataDir: dir, now: () => ++tick });

		expect(await store1.list()).toEqual([]);
		const linked = await store1.link({
			remoteId: 'remote-1',
			name: 'Build Box',
			peerId: 'Build Box',
		});
		expect(linked).toEqual({
			remoteId: 'remote-1',
			name: 'Build Box',
			peerId: 'Build Box',
			linked: true,
			updatedAt: 1001,
		});

		const filePath = path.join(dir, 'federation-stations.json');
		expect(fs.existsSync(filePath)).toBe(true);

		const store2 = createFederationStationsStore({ userDataDir: dir });
		expect(await store2.list()).toEqual([linked]);
	});

	it('preserves a linked: false tombstone on unlink and survives restarts', async () => {
		const dir = makeTempDir();
		let tick = 2000;
		const store1 = createFederationStationsStore({ userDataDir: dir, now: () => ++tick });

		await store1.link({ remoteId: 'r1', name: 'GPU Host', peerId: 'GPU Host' });
		const unlinked = await store1.unlink('r1');
		expect(unlinked).toEqual({
			remoteId: 'r1',
			name: 'GPU Host',
			peerId: 'GPU Host',
			linked: false,
			updatedAt: 2002,
		});

		// Unlinking an unknown remoteId also records a tombstone.
		const unknownTombstone = await store1.unlink('r2');
		expect(unknownTombstone).toEqual({
			remoteId: 'r2',
			name: 'r2',
			linked: false,
			updatedAt: 2003,
		});

		const store2 = createFederationStationsStore({ userDataDir: dir });
		expect(await store2.list()).toEqual([unlinked, unknownTombstone]);
	});

	it('migrates from renderer idempotently without resurrecting tombstones or overwriting records', async () => {
		const dir = makeTempDir();
		let tick = 3000;
		const store = createFederationStationsStore({ userDataDir: dir, now: () => ++tick });

		await store.link({ remoteId: 'existing', name: 'Main Name', peerId: 'Main Peer' });
		await store.link({ remoteId: 'tombstoned', name: 'Old Box', peerId: 'Old Box' });
		await store.unlink('tombstoned');

		const legacyFromRenderer: LinkedStationRecord[] = [
			{ remoteId: 'existing', name: 'Stale Renderer Name', peerId: 'Stale', linked: true },
			{ remoteId: 'tombstoned', name: 'Old Box', peerId: 'Old Box', linked: true },
			{
				remoteId: 'migrated-1',
				name: 'Studio Mac',
				peerId: 'Studio Mac',
				linked: true,
				updatedAt: 500,
			},
		];

		const firstPass = await store.migrateFromRenderer(legacyFromRenderer);
		expect(firstPass).toHaveLength(3);
		expect(firstPass.find((r) => r.remoteId === 'existing')).toMatchObject({
			name: 'Main Name',
			peerId: 'Main Peer',
			linked: true,
		});
		expect(firstPass.find((r) => r.remoteId === 'tombstoned')).toMatchObject({
			linked: false,
		});
		expect(firstPass.find((r) => r.remoteId === 'migrated-1')).toEqual({
			remoteId: 'migrated-1',
			name: 'Studio Mac',
			peerId: 'Studio Mac',
			linked: true,
			updatedAt: 500,
		});

		// Second migration with the same records is a no-op and does not fire listeners.
		const listener = vi.fn();
		store.subscribe(listener);
		const secondPass = await store.migrateFromRenderer(legacyFromRenderer);
		expect(secondPass).toEqual(firstPass);
		expect(listener).not.toHaveBeenCalled();
	});

	it('notifies subscribe and onChange listeners and supports unsubscribe', async () => {
		const dir = makeTempDir();
		const store = createFederationStationsStore({ userDataDir: dir, now: () => 4000 });
		const sub1 = vi.fn();
		const sub2 = vi.fn();

		const off1 = store.subscribe(sub1);
		const off2 = store.onChange(sub2);

		await store.link({ remoteId: 'r1', name: 'Alpha' });
		expect(sub1).toHaveBeenCalledTimes(1);
		expect(sub2).toHaveBeenCalledTimes(1);
		expect(sub1.mock.calls[0][0]).toEqual([
			{ remoteId: 'r1', name: 'Alpha', linked: true, updatedAt: 4000 },
		]);

		off1();
		await store.unlink('r1');
		expect(sub1).toHaveBeenCalledTimes(1);
		expect(sub2).toHaveBeenCalledTimes(2);
		expect(sub2.mock.calls[1][0]).toEqual([
			{ remoteId: 'r1', name: 'Alpha', linked: false, updatedAt: 4000 },
		]);
		off2();
	});

	it('supports swapping the singleton via setFederationStationsStoreForTests', () => {
		const dir = makeTempDir();
		const custom = createFederationStationsStore({ userDataDir: dir });
		setFederationStationsStoreForTests(custom);
		expect(getFederationStationsStore()).toBe(custom);
	});
});
