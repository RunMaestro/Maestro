/**
 * cacheStoreReads - conf's get() re-reads and re-parses the whole store file on
 * every call. The cache must serve repeat reads from one parse, and must never
 * serve a value the file no longer holds.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import Conf from 'conf';
import type Store from 'electron-store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	cacheStoreReads,
	createReadOnlyStoreView,
	getStoreReadOnly,
	readDotPath,
} from '../../../main/stores/cached-reads';

type Doc = Record<string, unknown>;

describe('readDotPath', () => {
	const doc = { a: { b: { c: 1 } }, 'x.y': 2, n: null, list: [1, 2] };

	it('walks dotted keys like conf does', () => {
		expect(readDotPath(doc, 'a.b.c')).toBe(1);
		expect(readDotPath(doc, 'a.b')).toEqual({ c: 1 });
		expect(readDotPath(doc, 'list')).toEqual([1, 2]);
	});

	it('treats an escaped dot as part of the key', () => {
		expect(readDotPath(doc, 'x\\.y')).toBe(2);
	});

	it('returns null for a stored null and undefined past it', () => {
		expect(readDotPath(doc, 'n')).toBeNull();
		expect(readDotPath(doc, 'n.deeper')).toBeUndefined();
		expect(readDotPath(doc, 'missing.deeper')).toBeUndefined();
	});

	it('refuses prototype keys', () => {
		expect(readDotPath(doc, '__proto__')).toBeUndefined();
		expect(readDotPath(doc, 'a.constructor')).toBeUndefined();
	});
});

describe('cacheStoreReads', () => {
	let dir: string;
	let deserialize: ReturnType<typeof vi.fn<(text: string) => Doc>>;
	let store: Store<Doc>;

	const filePath = () => path.join(dir, 'settings.json');
	/** Replace the file the way conf and maestro-cli do: write a temp file, rename it over. */
	const writeExternally = (doc: Doc) => {
		const tmp = `${filePath()}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(doc));
		fs.renameSync(tmp, filePath());
	};

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cached-reads-'));
		deserialize = vi.fn((text: string): Doc => JSON.parse(text));
		const conf = new Conf<Doc>({
			cwd: dir,
			configName: 'settings',
			defaults: { theme: 'dark', nested: { count: 1 }, list: ['a'] },
			deserialize,
		});
		store = cacheStoreReads(conf as unknown as Store<Doc>);
		deserialize.mockClear();
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('answers like conf, including dotted keys and defaults', () => {
		expect(store.get('theme')).toBe('dark');
		expect(store.get('nested.count')).toBe(1);
		expect(store.get('missing', 'fallback')).toBe('fallback');
		expect(store.get('missing')).toBeUndefined();
	});

	it('parses the file once for repeated reads of an unchanged file', () => {
		for (let i = 0; i < 20; i++) store.get('theme');
		store.get('nested');
		expect(deserialize).toHaveBeenCalledTimes(1);
	});

	it('hands out copies, so a caller mutating a value cannot change the next read', () => {
		const list = store.get('list') as string[];
		list.push('mutated');
		(store.get('nested') as { count: number }).count = 99;
		expect(store.get('list')).toEqual(['a']);
		expect(store.get('nested.count')).toBe(1);
	});

	it('sees a write made through the store, including inside its change event', () => {
		store.get('theme');
		const seen: unknown[] = [];
		store.onDidChange('theme', (value) => seen.push(value));
		store.set('theme', 'light');
		expect(store.get('theme')).toBe('light');
		expect(seen).toEqual(['light']);
	});

	it('sees a write made by another process (maestro-cli, a synced folder)', () => {
		expect(store.get('theme')).toBe('dark');
		writeExternally({ theme: 'external', nested: { count: 2 }, list: [] });
		expect(store.get('theme')).toBe('external');
		expect(store.get('nested.count')).toBe(2);
	});

	it('serves store.store from the warm cache as isolated clones without re-parsing', () => {
		const first = store.store as Doc;
		const second = store.store as Doc;
		expect(first).toEqual({ theme: 'dark', nested: { count: 1 }, list: ['a'] });
		expect(second).toEqual(first);
		expect(second).not.toBe(first);
		expect(deserialize).toHaveBeenCalledTimes(1);

		// Mutating the returned store snapshot must not leak into subsequent reads.
		(first.nested as { count: number }).count = 999;
		(first.list as string[]).push('leaked');
		expect(store.get('nested.count')).toBe(1);
		expect(store.get('list')).toEqual(['a']);
		expect(deserialize).toHaveBeenCalledTimes(1);
	});

	it('invalidates cache on _write before onDidChange subscribers run so one safe re-read serves all subscribers', () => {
		// Warm the cache once.
		expect(store.get('theme')).toBe('dark');
		expect(deserialize).toHaveBeenCalledTimes(1);
		deserialize.mockClear();

		const seenThemes: unknown[] = [];
		const seenNested: unknown[] = [];
		store.onDidChange('theme', (val) => {
			seenThemes.push(val);
			// Subscribers commonly read sibling keys inside the change handler.
			expect(store.get('nested.count')).toBe(1);
		});
		store.onDidChange('theme', () => {
			expect(store.get('theme')).toBe('light');
		});
		store.onDidChange('nested', (val) => seenNested.push(val));

		store.set('theme', 'light');
		// Multiple subscribers + reads after set() share a single safe stamp-before-read parse.
		expect(deserialize).toHaveBeenCalledTimes(1);
		deserialize.mockClear();

		store.set('nested', { count: 42, ignored: undefined });
		expect(deserialize).toHaveBeenCalledTimes(1);
		deserialize.mockClear();

		store.delete('list');
		expect(deserialize).toHaveBeenCalledTimes(1);
		deserialize.mockClear();

		expect(seenThemes).toEqual(['light']);
		expect(seenNested).toEqual([{ count: 42 }]);
		expect(store.get('theme')).toBe('light');
		expect(store.get('nested')).toEqual({ count: 42 });
		expect(store.get('list')).toBeUndefined();
		expect(store.store).toEqual({ theme: 'light', nested: { count: 42 } });
		expect(deserialize).toHaveBeenCalledTimes(0);

		// Verify the backing file on disk actually persisted the writes.
		expect(JSON.parse(fs.readFileSync(filePath(), 'utf8'))).toEqual({
			theme: 'light',
			nested: { count: 42 },
		});
	});

	it('never masks a racing external writer with a post-write stamp', () => {
		// Warm the cache, then hook _write to simulate an external writer landing
		// immediately after our atomic rename before any subscriber reads.
		expect(store.get('theme')).toBe('dark');
		const target = store as unknown as { _write: (value: unknown) => unknown };
		const wrappedWrite = target._write;
		target._write = function (value: unknown) {
			const result = wrappedWrite.call(this, value);
			writeExternally({ theme: 'from-cli', nested: { count: 77 }, list: ['cli'] });
			return result;
		};

		const seenInSubscriber: unknown[] = [];
		store.onDidChange('theme', () => {
			seenInSubscriber.push(store.get('theme'));
		});

		store.set('theme', 'from-desktop');

		// Because cache was invalidated instead of write-through stamped, the
		// subscriber and subsequent reads see the external writer's update instead
		// of stale cached desktop data pinned under the external writer's stamp.
		expect(seenInSubscriber).toEqual(['from-cli']);
		expect(store.get('theme')).toBe('from-cli');
		expect(store.get('nested.count')).toBe(77);
	});

	describe('getStoreReadOnly and createReadOnlyStoreView', () => {
		it('returns the exact same deeply-frozen object reference without cloning on repeat reads', () => {
			const first = getStoreReadOnly<{ count: number }>(store, 'nested');
			const second = getStoreReadOnly<{ count: number }>(store, 'nested');
			expect(first).toBe(second);
			expect(Object.isFrozen(first)).toBe(true);
			expect(() => {
				(first as { count: number }).count = 42;
			}).toThrow(TypeError);

			const list = getStoreReadOnly<string[]>(store, 'list');
			expect(list).toBe(getStoreReadOnly<string[]>(store, 'list'));
			expect(Object.isFrozen(list)).toBe(true);
			expect(() => {
				(list as string[]).push('x');
			}).toThrow(TypeError);
			expect(deserialize).toHaveBeenCalledTimes(1);
		});

		it('keeps regular store.get() returning fresh mutable clones even after a read-only read froze the cache', () => {
			const ro = getStoreReadOnly<{ count: number }>(store, 'nested');
			expect(Object.isFrozen(ro)).toBe(true);

			const mutable = store.get('nested') as { count: number };
			expect(mutable).not.toBe(ro);
			expect(Object.isFrozen(mutable)).toBe(false);
			mutable.count = 99;
			expect(getStoreReadOnly<{ count: number }>(store, 'nested')?.count).toBe(1);
		});

		it('invalidates the read-only cache on store.set() and external writes', () => {
			const before = getStoreReadOnly<{ count: number }>(store, 'nested');
			expect(before?.count).toBe(1);

			store.set('nested', { count: 7 });
			const afterSet = getStoreReadOnly<{ count: number }>(store, 'nested');
			expect(afterSet).not.toBe(before);
			expect(afterSet?.count).toBe(7);

			writeExternally({ theme: 'light', nested: { count: 12 }, list: ['z'] });
			const afterExternal = getStoreReadOnly<{ count: number }>(store, 'nested');
			expect(afterExternal?.count).toBe(12);
			expect(getStoreReadOnly<string[]>(store, 'list')).toEqual(['z']);
		});

		it('returns defaultValue untouched when key is missing', () => {
			const fallback = { fresh: true };
			const result = getStoreReadOnly(store, 'missing', fallback);
			expect(result).toBe(fallback);
			expect(Object.isFrozen(fallback)).toBe(false);
		});

		it('falls back to store.get() on unwrapped stores while preserving argument count', () => {
			const plain = { get: vi.fn((_key: string, def?: unknown) => def ?? 'val') };
			expect(getStoreReadOnly(plain, 'a')).toBe('val');
			expect(plain.get).toHaveBeenCalledWith('a');
			expect(getStoreReadOnly(plain, 'b', [])).toEqual([]);
			expect(plain.get).toHaveBeenCalledWith('b', []);
		});

		it('createReadOnlyStoreView delegates .get() through the zero-clone read-only path', () => {
			const view = createReadOnlyStoreView(store);
			const a = view.get('nested');
			const b = view.get('nested');
			expect(a).toBe(b);
			expect(Object.isFrozen(a)).toBe(true);
			expect(view.get('missing', 'fallback')).toBe('fallback');
		});
	});
});
