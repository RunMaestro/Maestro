/**
 * Tests for the Dataview page store (src/main/dataview/vault-cache.ts): the per-root file name, the round trip
 * of a parsed page (dates, links, `Map`, `Set`, nested list items), a reader over the same file, pages held in
 * memory when they cannot be written, and every reason a file is replaced.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

import { nodeSqliteBetterSqlite3Mock, openNodeSqliteDb } from '../../helpers/nodeSqlite';

vi.mock('better-sqlite3', () => nodeSqliteBetterSqlite3Mock());

import { parseRawPage } from '../../../shared/dataview';
import {
	DATAVIEW_INDEX_CACHE_VERSION,
	VaultPageReader,
	VaultPageStore,
	dataviewCachePath,
	decodeStoredHead,
	deleteVaultCache,
	encodeStoredPage,
	type StoredPage,
} from '../../../main/dataview/vault-cache';

const CONTENT = [
	'---',
	'due: 2026-09-05',
	'owner: "[[People/Pedram Amini]]"',
	'---',
	'# Section',
	'- [ ] parent #tag [due:: 2026-10-01] [[Other|shown]]',
	'\t- [x] child ^block',
	'- plain',
].join('\n');

const raw = (pagePath: string, content = CONTENT) =>
	parseRawPage({ path: pagePath, content, ctime: 1000, mtime: 2000.5, size: content.length });

const stored = (pagePath: string, content = CONTENT): StoredPage =>
	encodeStoredPage(raw(pagePath, content), {
		size: content.length,
		mtime: 2000.5,
		ctime: 1000,
		oversized: false,
	});

const MANIFEST = { files: ['A.md', 'data/x.csv'], folders: ['data'], stars: ['A.md'] };

describe('vault page store', () => {
	let dir: string;
	let file: string;
	let open: VaultPageStore[];
	const onError = vi.fn();

	const openStore = (at: string | null = file, root = '/vault', remote: string | null = null) => {
		const store = VaultPageStore.open(at, root, remote, onError);
		open.push(store);
		return store;
	};
	/** A closed store file holding `A.md` and a manifest. */
	const writeStore = () => {
		const store = openStore();
		store.put([['A.md', stored('A.md')]]);
		store.putManifest(MANIFEST);
		store.close();
	};

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataview-cache-'));
		file = path.join(dir, 'nested', 'root.sqlite');
		open = [];
		onError.mockClear();
	});

	afterEach(() => {
		for (const store of open) store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('names one file per root and remote, by SHA-1', () => {
		const local = dataviewCachePath(dir, '/vault', null);
		expect(path.dirname(local)).toBe(dir);
		expect(path.basename(local)).toMatch(/^[0-9a-f]{40}\.sqlite$/);
		expect(dataviewCachePath(dir, '/vault', null)).toBe(local);
		expect(dataviewCachePath(dir, '/vault', 'remote-1')).not.toBe(local);
		expect(dataviewCachePath(dir, '/other', null)).not.toBe(local);
	});

	it('gives a page back as its raw parse had it, after a restart', () => {
		writeStore();
		const store = openStore();
		const { lists, ...head } = raw('A.md');

		expect(store.manifest()).toEqual(MANIFEST);
		expect(store.paths()).toEqual(['A.md']);
		const page = store.head('A.md')!;
		expect(page).toMatchObject({ mtime: 2000.5, oversized: false, listCount: 3, taskCount: 2 });
		expect(decodeStoredHead(page)).toEqual(head);
		// `toEqual` ignores classes: each item's links must still be links.
		expect(store.lists('A.md')).toEqual(lists);
		expect(store.lists('A.md')[0].link.toFile().path).toBe('A.md');
		expect(store.lists('A.md')[0].links[0].path).toBe('Other');
	});

	it('serves what the store writes to a reader of the same file, removals included', () => {
		const store = openStore();
		store.put([
			['A.md', stored('A.md')],
			['B.md', stored('B.md', 'no lists')],
		]);
		const reader = new VaultPageReader(store.sharedFile);
		expect(reader.lists('A.md')).toHaveLength(3);
		expect(reader.lists('B.md')).toEqual([]);

		store.put([['A.md', stored('A.md', '- one')]]);
		store.remove(['B.md']);
		expect(reader.lists('A.md').map((item) => item.text)).toEqual(['one']);
		expect(reader.head('B.md')).toBeNull();
		reader.close();
	});

	it('keeps pages in memory without a file', () => {
		const store = openStore(null);
		store.put([['A.md', stored('A.md')]]);
		expect(store.sharedFile).toBeNull();
		expect(store.lists('A.md')).toHaveLength(3);

		const reader = new VaultPageReader(null);
		reader.hold('A.md', store.heldPage('A.md'));
		expect(reader.lists('A.md')).toEqual(store.lists('A.md'));
		store.remove(['A.md']);
		expect(store.head('A.md')).toBeNull();
	});

	it('holds a page it cannot write ahead of the older one in the file, and reports once', () => {
		const store = openStore();
		store.put([['A.md', stored('A.md')]]);
		const db = openNodeSqliteDb<{ exec(sql: string): void; close(): void }>(file);
		db.exec(
			"CREATE TRIGGER full BEFORE INSERT ON pages BEGIN SELECT RAISE(ABORT, 'disk full'); END"
		);
		db.close();

		store.put([['A.md', stored('A.md', '- newer')]]);
		store.put([['C.md', stored('C.md', '- c')]]);
		expect(onError).toHaveBeenCalledTimes(1);
		expect(store.lists('A.md').map((item) => item.text)).toEqual(['newer']);
		expect(store.heldPage('C.md')).not.toBeNull();
	});

	it('replaces a file of another version, another root, or another remote', () => {
		writeStore();
		expect(openStore(file, '/elsewhere').manifest()).toBeNull();
		open.pop()!.close();
		writeStore();
		expect(openStore(file, '/vault', 'remote-1').manifest()).toBeNull();
		open.pop()!.close();

		writeStore();
		const db = openNodeSqliteDb<{ exec(sql: string): void; close(): void }>(file);
		db.exec(`PRAGMA user_version = ${DATAVIEW_INDEX_CACHE_VERSION - 1}`);
		db.close();
		const store = openStore();
		expect(store.manifest()).toBeNull();
		expect(store.paths()).toEqual([]);
	});

	it('replaces a damaged file and works from then on', () => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(
			file,
			'not a database, and long enough to have a header to misread'.repeat(20)
		);
		const store = openStore();
		expect(store.manifest()).toBeNull();
		store.put([['A.md', stored('A.md')]]);
		expect(store.sharedFile).toBe(file);
		expect(store.head('A.md')).not.toBeNull();
	});

	it('falls back to memory when the file cannot be created', () => {
		fs.writeFileSync(path.join(dir, 'nested'), 'a file where the folder should be');
		const store = openStore();
		expect(onError).toHaveBeenCalled();
		store.put([['A.md', stored('A.md')]]);
		expect(store.lists('A.md')).toHaveLength(3);
	});

	it('removes the JSON caches of older versions', async () => {
		const base = file.replace(/\.sqlite$/, '');
		fs.mkdirSync(base, { recursive: true });
		fs.writeFileSync(path.join(base, 'manifest.json'), '{"version":2}');
		fs.writeFileSync(`${base}.json`, '{"version":1}');
		openStore();
		expect(fs.existsSync(`${base}.json`)).toBe(false);
		await vi.waitFor(() => expect(fs.existsSync(base)).toBe(false), { interval: 5 });
	});

	it('deletes a cache, and tolerates a missing one', async () => {
		writeStore();
		await deleteVaultCache(file);
		expect(fs.readdirSync(path.dirname(file))).toEqual([]);
		await expect(deleteVaultCache(file)).resolves.toBeUndefined();
	});
});
