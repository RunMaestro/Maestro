import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const { openSyncSpy, readSyncSpy, statSyncSpy, readFilePromiseSpy } = vi.hoisted(() => ({
	openSyncSpy: vi.fn(),
	readSyncSpy: vi.fn(),
	statSyncSpy: vi.fn(),
	readFilePromiseSpy: vi.fn(),
}));

vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	openSyncSpy.mockImplementation((...args: Parameters<typeof actual.openSync>) =>
		actual.openSync(...args)
	);
	readSyncSpy.mockImplementation((...args: Parameters<typeof actual.readSync>) =>
		actual.readSync(...args)
	);
	statSyncSpy.mockImplementation((...args: Parameters<typeof actual.statSync>) =>
		actual.statSync(...args)
	);
	const merged = {
		...actual,
		openSync: openSyncSpy,
		readSync: readSyncSpy,
		statSync: statSyncSpy,
	};
	return { ...merged, default: merged };
});

vi.mock('fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs/promises')>();
	readFilePromiseSpy.mockImplementation((...args: Parameters<typeof actual.readFile>) =>
		actual.readFile(...args)
	);
	const merged = { ...actual, readFile: readFilePromiseSpy };
	return { ...merged, default: merged };
});

import {
	SESSIONS_REGISTRY,
	STORE_SCHEMA_KEY,
	StoreWriteError,
	clearStoreSchemaCache,
	inspectStoreSchemaVersion,
	quarantineStoreFile,
	readStoreDocument,
	writeStoreDocument,
} from '../../../../shared/maestro-lib/store/io';

describe('store/io stat-validated schema cache', () => {
	let dir: string;
	let sessionsFile: string;

	const makeLargeV1Doc = (tag: string) => ({
		sessions: Array.from({ length: 40 }, (_, i) => ({
			id: `session-${i}`,
			name: `Session ${i} (${tag}) padded to exceed the 512-byte schema prefix window`,
		})),
	});

	beforeEach(() => {
		clearStoreSchemaCache();
		openSyncSpy.mockClear();
		readSyncSpy.mockClear();
		statSyncSpy.mockClear();
		readFilePromiseSpy.mockClear();
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-store-cache-'));
		sessionsFile = path.join(dir, 'maestro-sessions.json');
	});

	afterEach(() => {
		clearStoreSchemaCache();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('hits cache with 0 reads on repeated inspections and read-then-write of an unchanged file', async () => {
		// Seed a large v1 store file without maestroSchemaVersion (> 2 KB).
		const initial = makeLargeV1Doc('seed');
		const initialText = JSON.stringify(initial, null, '\t');
		expect(Buffer.byteLength(initialText, 'utf-8')).toBeGreaterThan(2048);
		fs.writeFileSync(sessionsFile, initialText);

		openSyncSpy.mockClear();
		readSyncSpy.mockClear();
		readFilePromiseSpy.mockClear();

		// First inspection misses cache and reads from a single open fd.
		expect(inspectStoreSchemaVersion(sessionsFile)).toBe(1);
		expect(openSyncSpy).toHaveBeenCalledTimes(1);
		expect(readSyncSpy.mock.calls.length).toBeGreaterThan(0);
		expect(readFilePromiseSpy).not.toHaveBeenCalled();

		openSyncSpy.mockClear();
		readSyncSpy.mockClear();
		readFilePromiseSpy.mockClear();

		// Repeated inspections on the unchanged file hit the stat-validated cache with 0 reads.
		expect(inspectStoreSchemaVersion(sessionsFile)).toBe(1);
		expect(inspectStoreSchemaVersion(sessionsFile)).toBe(1);
		expect(openSyncSpy).not.toHaveBeenCalled();
		expect(readSyncSpy).not.toHaveBeenCalled();
		expect(readFilePromiseSpy).not.toHaveBeenCalled();

		// A fresh readStoreDocument also seeds the cache from its open fd so the
		// immediately following writeStoreDocument reads 0 bytes for schema inspection.
		clearStoreSchemaCache();
		const readResult = await readStoreDocument<typeof initial>(sessionsFile);
		expect(readResult.status).toBe('ok');

		openSyncSpy.mockClear();
		readSyncSpy.mockClear();
		readFilePromiseSpy.mockClear();

		await writeStoreDocument(sessionsFile, makeLargeV1Doc('write-after-read'), {
			registry: SESSIONS_REGISTRY,
		});
		expect(openSyncSpy).not.toHaveBeenCalled();
		expect(readSyncSpy).not.toHaveBeenCalled();
		expect(readFilePromiseSpy).not.toHaveBeenCalled();
		expect(JSON.parse(await fsPromises.readFile(sessionsFile, 'utf-8')).sessions[0].name).toContain(
			'write-after-read'
		);
	});

	it('invalidates cache after writeStoreDocument so an intervening external schema upgrade is always detected and refused', async () => {
		await writeStoreDocument(sessionsFile, makeLargeV1Doc('v1-initial'));

		// Because writeStoreDocument invalidates instead of seeding post-write, even
		// if a subsequent write sees an unchanged or colliding stat signature (e.g.
		// an external newer build upgraded the file in the same mtime tick right after
		// atomicWriteFile), it MUST open and inspect the file on disk.
		const upgradedText = JSON.stringify(
			{
				[STORE_SCHEMA_KEY]: 2,
				...makeLargeV1Doc('v2-external'),
			},
			null,
			'\t'
		);
		fs.writeFileSync(sessionsFile, upgradedText);

		openSyncSpy.mockClear();
		readSyncSpy.mockClear();

		await expect(
			writeStoreDocument(sessionsFile, makeLargeV1Doc('v1-stale-overwrite'))
		).rejects.toBeInstanceOf(StoreWriteError);
		expect(openSyncSpy).toHaveBeenCalledTimes(1);
		expect(fs.readFileSync(sessionsFile, 'utf-8')).toBe(upgradedText);

		// Retry while still v2 must re-inspect and still fail (refused versions are never cached).
		openSyncSpy.mockClear();
		await expect(
			writeStoreDocument(sessionsFile, makeLargeV1Doc('v1-retry'))
		).rejects.toBeInstanceOf(StoreWriteError);
		expect(openSyncSpy).toHaveBeenCalledTimes(1);

		// Once externally restored back to v1, the write succeeds (error was never cached).
		fs.writeFileSync(sessionsFile, JSON.stringify(makeLargeV1Doc('restored-v1'), null, '\t'));
		await expect(
			writeStoreDocument(sessionsFile, makeLargeV1Doc('v1-after-restore'))
		).resolves.toBeDefined();

		// Even without any external modification, a consecutive write after a write
		// must re-inspect disk because post-write invalidation never seeds the cache.
		openSyncSpy.mockClear();
		await writeStoreDocument(sessionsFile, makeLargeV1Doc('v1-consecutive'));
		expect(openSyncSpy).toHaveBeenCalledTimes(1);
	});

	it('still performs registry wipe backup when emptying a cached store file', async () => {
		await writeStoreDocument(sessionsFile, makeLargeV1Doc('populated'), {
			registry: SESSIONS_REGISTRY,
		});
		const read = await readStoreDocument(sessionsFile);
		expect(read.status).toBe('ok');

		// Emptying the registry hits the schema cache populated by readStoreDocument,
		// but wipe backup still reads the existing list from disk.
		openSyncSpy.mockClear();
		const wiped = await writeStoreDocument(
			sessionsFile,
			{ sessions: [] },
			{ registry: SESSIONS_REGISTRY }
		);
		expect(openSyncSpy).not.toHaveBeenCalled();
		expect(wiped.backup).toMatchObject({ status: 'backed-up', count: 40 });
	});

	it('evicts the cache entry on quarantineStoreFile and handles >64 distinct files cleanly', async () => {
		await writeStoreDocument(sessionsFile, makeLargeV1Doc('pre-quarantine'));
		expect(inspectStoreSchemaVersion(sessionsFile)).toBe(1);
		await quarantineStoreFile(sessionsFile, new Date(2026, 8, 22, 7, 15, 30));

		// Recreate as v2 at the same path and ensure it is inspected and refused.
		fs.writeFileSync(
			sessionsFile,
			JSON.stringify({ [STORE_SCHEMA_KEY]: 3, sessions: [] }, null, '\t')
		);
		await expect(writeStoreDocument(sessionsFile, { sessions: [] })).rejects.toBeInstanceOf(
			StoreWriteError
		);

		// Bounded cache (>64 distinct files) works without error.
		for (let i = 0; i < 70; i++) {
			const file = path.join(dir, `store-${i}.json`);
			await writeStoreDocument(file, { n: i });
			expect(inspectStoreSchemaVersion(file)).toBe(1);
		}
		expect(JSON.parse(fs.readFileSync(path.join(dir, 'store-69.json'), 'utf-8'))).toEqual({
			n: 69,
		});
	});
});
