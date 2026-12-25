/**
 * The Dataview render cache (src/main/dataview/render-cache.ts): a block's output is kept per note,
 * keyed by the note's content hash, so a changed note never answers with an old output; the host is
 * part of the key; Rebuild Index drops a vault's outputs; and an oversized or unreadable entry is a
 * miss, never an error.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
	DATAVIEW_RENDER_CACHE_MAX_BLOCKS,
	DATAVIEW_RENDER_CACHE_MAX_VALUE_BYTES,
	createDataviewRenderCache,
	type DataviewRenderCache,
	type DataviewRenderCacheEntryKey,
} from '../../../main/dataview/render-cache';

let dir: string;
let cache: DataviewRenderCache;

function key(overrides: Partial<DataviewRenderCacheEntryKey> = {}): DataviewRenderCacheEntryKey {
	return {
		filePath: '/vault/Investments/Dashboard.md',
		sshRemoteId: null,
		contentHash: 'v1',
		kind: 'dataview',
		source: 'LIST',
		...overrides,
	};
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataview-render-cache-'));
	cache = createDataviewRenderCache(() => dir);
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('createDataviewRenderCache', () => {
	it('answers a put for the same note content, block kind, and source', async () => {
		expect(await cache.get(key())).toBeNull();
		expect(await cache.put(key(), { rows: [1, 2] })).toBe(true);
		expect(await cache.get(key())).toEqual({ rows: [1, 2] });
		// A second block of the same note is kept beside the first.
		await cache.put(key({ kind: 'tasks', source: 'not done' }), 'tasks');
		expect(await cache.get(key())).toEqual({ rows: [1, 2] });
		expect(await cache.get(key({ kind: 'tasks', source: 'not done' }))).toBe('tasks');
	});

	it('misses once the note content changes, and a put for the new content drops the old outputs', async () => {
		await cache.put(key(), 'old');
		await cache.put(key({ source: 'TABLE x' }), 'old table');
		expect(await cache.get(key({ contentHash: 'v2' }))).toBeNull();

		await cache.put(key({ contentHash: 'v2' }), 'new');
		expect(await cache.get(key({ contentHash: 'v2' }))).toBe('new');
		expect(await cache.get(key({ contentHash: 'v2', source: 'TABLE x' }))).toBeNull();
		expect(await cache.get(key())).toBeNull();
	});

	it('keeps the same path on two hosts apart, and a block kind apart from its source', async () => {
		await cache.put(key(), 'local');
		await cache.put(key({ sshRemoteId: 'remote-1' }), 'remote');
		expect(await cache.get(key())).toBe('local');
		expect(await cache.get(key({ sshRemoteId: 'remote-1' }))).toBe('remote');
		expect(await cache.get(key({ kind: 'dataviewjs' }))).toBeNull();
	});

	it('refuses an output over the size cap, and a new block past the per-note cap', async () => {
		expect(await cache.put(key(), 'x'.repeat(DATAVIEW_RENDER_CACHE_MAX_VALUE_BYTES))).toBe(false);
		expect(await cache.get(key())).toBeNull();

		for (let i = 0; i < DATAVIEW_RENDER_CACHE_MAX_BLOCKS; i++) {
			expect(await cache.put(key({ source: `LIST ${i}` }), i)).toBe(true);
		}
		expect(await cache.put(key({ source: 'one too many' }), 'x')).toBe(false);
		// Replacing a block already kept is not a new block.
		expect(await cache.put(key({ source: 'LIST 0' }), 'again')).toBe(true);
		expect(await cache.get(key({ source: 'LIST 0' }))).toBe('again');
	});

	it('reads a torn or foreign file as a miss, and the next put replaces it', async () => {
		await cache.put(key(), 'kept');
		const [name] = fs.readdirSync(dir);
		fs.writeFileSync(path.join(dir, name), '{"version":1,"filePath":');
		expect(await cache.get(key())).toBeNull();
		expect(await cache.put(key(), 'again')).toBe(true);
		expect(await cache.get(key())).toBe('again');
	});

	it('reads a file of another version as a miss', async () => {
		await cache.put(key(), 'kept');
		const file = path.join(dir, fs.readdirSync(dir)[0]);
		const note = JSON.parse(fs.readFileSync(file, 'utf8'));
		fs.writeFileSync(file, JSON.stringify({ ...note, version: note.version - 1 }));
		expect(await cache.get(key())).toBeNull();
	});

	it('clears every note at or under a vault root on that host, and nothing else', async () => {
		await cache.put(key(), 'inside');
		await cache.put(key({ filePath: '/vault/Note.md' }), 'root note');
		await cache.put(key({ filePath: '/vault-other/Note.md' }), 'sibling vault');
		await cache.put(key({ sshRemoteId: 'remote-1' }), 'remote');

		await cache.clearUnder('/vault', null);

		expect(await cache.get(key())).toBeNull();
		expect(await cache.get(key({ filePath: '/vault/Note.md' }))).toBeNull();
		expect(await cache.get(key({ filePath: '/vault-other/Note.md' }))).toBe('sibling vault');
		expect(await cache.get(key({ sshRemoteId: 'remote-1' }))).toBe('remote');
	});

	it('is a no-op with no folder (before userData exists), and clearing a folder never written is fine', async () => {
		const off = createDataviewRenderCache(() => null);
		expect(await off.put(key(), 'x')).toBe(false);
		expect(await off.get(key())).toBeNull();
		await off.clearUnder('/vault', null);

		const unwritten = createDataviewRenderCache(() => path.join(dir, 'missing'));
		await expect(unwritten.clearUnder('/vault', null)).resolves.toBeUndefined();
	});
});
