/**
 * @fileoverview Stat-validated settings document cache in createRuntimeClient.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as storeIo from '../../../../shared/maestro-lib/store/io';
import {
	clearSettingsDocumentCache,
	createRuntimeClient,
	type RuntimeClientDeps,
} from '../../../../shared/maestro-lib/runtime/client';

function makeTestClient(settingsFile: string) {
	const deps = {
		paths: { settingsFile },
		repository: {},
		bus: { emit: vi.fn(), subscribe: vi.fn(() => () => {}) },
		host: { id: 'test-host', name: 'test', version: '1.0.0', mode: 'runtime' },
		phase: () => 'open',
		fencedReason: () => '',
		shutdown: async () => {},
		listProviders: async () => [],
		turns: {},
		autoRun: {},
		groupChats: {},
		consults: { api: {}, cancelForSource: () => 0, cancelForRemoteAsker: () => 0 },
		history: {},
	} as unknown as RuntimeClientDeps;
	return createRuntimeClient(deps);
}

describe('createRuntimeClient settings document cache', () => {
	let tmpDir: string;
	let settingsFile: string;

	beforeEach(() => {
		clearSettingsDocumentCache();
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-client-cache-'));
		settingsFile = path.join(tmpDir, 'maestro-settings.json');
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearSettingsDocumentCache();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('avoids redundant readStoreDocument calls when file stat is unchanged', async () => {
		fs.writeFileSync(
			settingsFile,
			JSON.stringify({
				theme: 'dark',
				nested: { flag: true },
				sshRemotes: [{ id: 'r1', name: 'Prod', host: 'example.com' }],
			}),
			'utf8'
		);

		const readSpy = vi.spyOn(storeIo, 'readStoreDocument');
		const client = makeTestClient(settingsFile);

		const first = await client.settings.get(['theme', 'nested']);
		expect(first.ok).toBe(true);
		if (first.ok) {
			expect(first.value).toEqual({ theme: 'dark', nested: { flag: true } });
		}
		expect(readSpy).toHaveBeenCalledTimes(1);

		const second = await client.settings.get(['theme']);
		expect(second.ok).toBe(true);
		if (second.ok) {
			expect(second.value).toEqual({ theme: 'dark' });
		}
		expect(readSpy).toHaveBeenCalledTimes(1);

		const remotes = await client.settings.sshRemotes();
		expect(remotes.ok).toBe(true);
		if (remotes.ok) {
			expect(remotes.value).toEqual([{ id: 'r1', name: 'Prod', host: 'example.com' }]);
		}
		expect(readSpy).toHaveBeenCalledTimes(1);
	});

	it('clones returned objects and arrays so caller mutations never corrupt the cache', async () => {
		fs.writeFileSync(
			settingsFile,
			JSON.stringify({
				nested: { count: 1 },
				sshRemotes: [{ id: 'r1', name: 'Origin' }],
			}),
			'utf8'
		);

		const client = makeTestClient(settingsFile);

		const first = await client.settings.get(['nested']);
		expect(first.ok).toBe(true);
		if (first.ok) {
			(first.value.nested as { count: number }).count = 999;
		}

		const second = await client.settings.get(['nested']);
		expect(second.ok).toBe(true);
		if (second.ok) {
			expect(second.value.nested).toEqual({ count: 1 });
		}

		const remotesFirst = await client.settings.sshRemotes();
		expect(remotesFirst.ok).toBe(true);
		if (remotesFirst.ok) {
			remotesFirst.value.push({ id: 'mutated' } as never);
			(remotesFirst.value[0] as { name: string }).name = 'Tampered';
		}

		const remotesSecond = await client.settings.sshRemotes();
		expect(remotesSecond.ok).toBe(true);
		if (remotesSecond.ok) {
			expect(remotesSecond.value).toEqual([{ id: 'r1', name: 'Origin' }]);
		}
	});

	it('invalidates immediately when file size or mtime changes', async () => {
		fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'dark' }), 'utf8');
		const readSpy = vi.spyOn(storeIo, 'readStoreDocument');
		const client = makeTestClient(settingsFile);

		const initial = await client.settings.get(['theme']);
		expect(initial.ok && initial.value.theme).toBe('dark');
		expect(readSpy).toHaveBeenCalledTimes(1);

		// Size change
		fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'solarized-light' }), 'utf8');
		const afterSizeChange = await client.settings.get(['theme']);
		expect(afterSizeChange.ok && afterSizeChange.value.theme).toBe('solarized-light');
		expect(readSpy).toHaveBeenCalledTimes(2);

		// Same byte size, explicit mtime bump
		fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'nordic-twilight' }), 'utf8');
		const future = new Date(Date.now() + 10_000);
		fs.utimesSync(settingsFile, future, future);
		const afterMtimeChange = await client.settings.get(['theme']);
		expect(afterMtimeChange.ok && afterMtimeChange.value.theme).toBe('nordic-twilight');
		expect(readSpy).toHaveBeenCalledTimes(3);
	});

	it('evicts the cache entry when the file is deleted', async () => {
		fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'dark' }), 'utf8');
		const client = makeTestClient(settingsFile);

		const before = await client.settings.get(['theme']);
		expect(before.ok && before.value).toEqual({ theme: 'dark' });

		fs.unlinkSync(settingsFile);

		const afterDelete = await client.settings.get(['theme']);
		expect(afterDelete.ok && afterDelete.value).toEqual({});
	});

	it('never caches read or parse errors', async () => {
		fs.writeFileSync(settingsFile, '{ not valid json', 'utf8');
		const readSpy = vi.spyOn(storeIo, 'readStoreDocument');
		const client = makeTestClient(settingsFile);

		const firstErr = await client.settings.get(['theme']);
		expect(firstErr.ok).toBe(false);
		expect(readSpy).toHaveBeenCalledTimes(1);

		// Second call while still corrupt must re-read rather than serving a cached error
		const secondErr = await client.settings.get(['theme']);
		expect(secondErr.ok).toBe(false);
		expect(readSpy).toHaveBeenCalledTimes(2);

		// Fixing the file immediately succeeds
		fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'recovered' }), 'utf8');
		const recovered = await client.settings.get(['theme']);
		expect(recovered.ok && recovered.value).toEqual({ theme: 'recovered' });
		expect(readSpy).toHaveBeenCalledTimes(3);
	});
});
