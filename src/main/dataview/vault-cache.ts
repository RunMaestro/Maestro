/**
 * The per-root page store of a Dataview index (M4, DV-5): one SQLite file per `(root, sshRemoteId)` under
 * `<userData>/dataview-cache/`, named by the SHA-1 of the pair. It holds every file and folder of the vault
 * (link resolution needs the whole file set before any page is read), the starred paths, and each page's RAW
 * parse with the `mtime` and `size` it was parsed at.
 *
 * It is where the parsed vault lives, not a copy of it. A page is kept in two parts: its head (fields, tags,
 * links, frontmatter), which an index loads, and its list items, which it reads back only for a query that
 * asks. The items are most of the data: a vault with 193 MB of markdown and 19k pages parsed to 588 MB of
 * JSON, 546 MB of it 717k list items, and holding that in main and again in the query worker is what ran the
 * app out of memory. The query worker opens the same file read-only ({@link VaultPageReader}), so the parse
 * never crosses to it.
 *
 * Pages are stored before link resolution, as upstream's persister stores them: the same file resolves its
 * links differently once other files appear or vanish, so an index resolves them again on load. Values go
 * through upstream's `Transferable` codec plus `dataviewJsonReplacer`, so dates, durations, links, `Map`, and
 * `Set` survive JSON; the text is compressed with zstd, about a ninth of its size.
 *
 * Without a cache folder, or once the file cannot be written, pages stay in memory in that same compressed
 * form, outside the JavaScript heap. Electron-free: the query worker loads this module. See
 * docs/agent-guides/DATAVIEW.md ("Disk cache (DV-5)").
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import Database from 'better-sqlite3';
import {
	Transferable,
	dataviewJsonReplacer,
	dataviewJsonReviver,
	type PageMetadata,
} from '../../shared/dataview';
import { decodeListItems, encodeListItems } from './list-codec';

/**
 * Bump whenever the cached page data changes shape or derivation: M1 (`extractMetadata`), the vendored
 * `parsePage`, the `Transferable` codec, or this file's layout. A cache with another version is discarded
 * and the root is scanned again; the fingerprint cannot see a parser change. 2: a folder of JSON shards.
 * 3: SQLite, lists apart from the rest.
 */
export const DATAVIEW_INDEX_CACHE_VERSION = 3;

/** The folder under userData that holds every root's cache file. */
export const DATAVIEW_CACHE_DIR_NAME = 'dataview-cache';

/** Level 1: twice as fast to write as the default for about the same size on this data. */
const ZSTD_OPTIONS = { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } };

/** What an index keeps in memory about a stored page: its fingerprint, and how much its lists hold. */
export interface StoredPageInfo {
	size: number;
	mtime: number;
	ctime: number;
	/** Indexed with `file.*` fields only (over the size cap); its text was never read. */
	oversized: boolean;
	listCount: number;
	taskCount: number;
}

/** A page as an index loads it: everything but its list items. */
export interface StoredPageHead extends StoredPageInfo {
	/** The raw parse without `lists`, as compressed JSON. */
	head: Uint8Array;
}

/** One page as stored. */
export interface StoredPage extends StoredPageHead {
	/** The raw `lists` (`encodeListItems`), compressed. Null when the page has none. */
	lists: Uint8Array | null;
}

/** The vault around its pages. */
export interface VaultManifest {
	files: string[];
	folders: string[];
	stars: string[];
}

/** `<cacheDir>/<sha1 of root + sshRemoteId>.sqlite`, the root's cache file. */
export function dataviewCachePath(
	cacheDir: string,
	root: string,
	sshRemoteId: string | null
): string {
	const hash = crypto
		.createHash('sha1')
		.update(`${root}\0${sshRemoteId ?? ''}`)
		.digest('hex');
	return path.join(cacheDir, `${hash}.sqlite`);
}

/** Encode a page's raw parse (`parseRawPage`) for storage. */
export function encodeStoredPage(
	raw: PageMetadata,
	stat: Pick<StoredPageInfo, 'size' | 'mtime' | 'ctime' | 'oversized'>
): StoredPage {
	const { lists, ...head } = raw;
	return {
		size: stat.size,
		mtime: stat.mtime,
		ctime: stat.ctime,
		oversized: stat.oversized,
		listCount: lists.length,
		taskCount: lists.filter((item) => item.task).length,
		head: packText(encodeRaw(head)),
		lists: lists.length > 0 ? packText(encodeListItems(raw.path, lists)) : null,
	};
}

/** The form a raw parse travels in, here and in a `dataviewjs` snapshot. */
function encodeRaw(value: unknown): string {
	return JSON.stringify(Transferable.transferable(value), dataviewJsonReplacer);
}

function packText(text: string): Uint8Array {
	return zlib.zstdCompressSync(text, ZSTD_OPTIONS);
}

function unpackText(data: Uint8Array): string {
	return zlib.zstdDecompressSync(data).toString('utf8');
}

/** A page's head, decoded fresh on every call: `finishPage` mutates what it is given. */
export function decodeStoredHead(page: StoredPageHead): Partial<PageMetadata> {
	return Transferable.value(JSON.parse(unpackText(page.head), dataviewJsonReviver));
}

interface PageRow {
	size: number;
	mtime: number;
	ctime: number;
	oversized: number;
	list_count: number;
	task_count: number;
	head: Uint8Array;
}

const HEAD_COLUMNS = 'size, mtime, ctime, oversized, list_count, task_count, head';

interface ReadStatements {
	head: Database.Statement;
	lists: Database.Statement;
}

function headFromRow(row: PageRow): StoredPageHead {
	return {
		size: row.size,
		mtime: row.mtime,
		ctime: row.ctime,
		oversized: row.oversized !== 0,
		listCount: row.list_count,
		taskCount: row.task_count,
		head: row.head,
	};
}

/** Reads stored pages: from the cache file, or from the pages held in memory because they are not in it. */
export class VaultPageReader {
	/** Pages the file does not have, or has only in an older form. */
	protected readonly held = new Map<string, StoredPage>();
	protected db: Database.Database | null = null;
	private statements: ReadStatements | null = null;
	private closed = false;

	/** Open `file` read-only (the query worker). Null reads held pages only. */
	constructor(protected readonly file: string | null) {}

	/** Keep `page` in memory, ahead of the file. Null forgets it, so the file answers again. */
	hold(pagePath: string, page: StoredPage | null): void {
		if (page) this.held.set(pagePath, page);
		else this.held.delete(pagePath);
	}

	/** A stored page without its list items, or null when there is none. */
	head(pagePath: string): StoredPageHead | null {
		const held = this.held.get(pagePath);
		if (held) return held;
		if (!this.file) return null;
		const row = this.read(({ head }) => head.get(pagePath)) as PageRow | undefined;
		return row ? headFromRow(row) : null;
	}

	/** A page's list items as its raw parse had them. Empty when it has none, or is not stored any more. */
	lists(pagePath: string): PageMetadata['lists'] {
		const data = this.listData(pagePath);
		return data ? decodeListItems(pagePath, unpackText(data)) : [];
	}

	/** A page as `{ path, data }` JSON text, with the head spliced in as stored, never parsed. */
	pageText(pagePath: string, withLists: boolean): string | null {
		const page = this.head(pagePath);
		if (!page) return null;
		const lists = withLists && page.listCount > 0 ? encodeRaw(this.lists(pagePath)) : '[]';
		// The head is never empty (it always has `path`), so its text ends in a field and `}`.
		return `{"path":${JSON.stringify(pagePath)},"data":${unpackText(page.head).slice(0, -1)},"lists":${lists}}}`;
	}

	/** Close the file. A later read opens it again for that read only. */
	close(): void {
		this.statements = null;
		const db = this.db;
		this.db = null;
		db?.close();
		this.closed = true;
	}

	private listData(pagePath: string): Uint8Array | null {
		const held = this.held.get(pagePath);
		if (held) return held.lists;
		if (!this.file) return null;
		const row = this.read(({ lists }) => lists.get(pagePath)) as
			| { lists: Uint8Array | null }
			| undefined;
		return row?.lists ?? null;
	}

	private read<T>(run: (statements: ReadStatements) => T): T {
		if (this.closed) {
			const once = new VaultPageReader(this.file);
			try {
				return once.read(run);
			} finally {
				once.close();
			}
		}
		this.db ??= new Database(this.file!, { readonly: true, fileMustExist: true });
		this.statements ??= {
			head: this.db.prepare(`SELECT ${HEAD_COLUMNS} FROM pages WHERE path = ?`),
			lists: this.db.prepare('SELECT lists FROM pages WHERE path = ?'),
		};
		return run(this.statements);
	}
}

/** The writable store an index owns. Opening it never throws; see {@link VaultPageStore.open}. */
export class VaultPageStore extends VaultPageReader {
	/** Whether the file takes writes. Off without a cache folder, and for good after a failed write. */
	private writable = false;

	private constructor(
		file: string | null,
		private readonly onError: (error: unknown, what: string) => void
	) {
		super(file);
	}

	/**
	 * Open the store of `root`, creating it when there is none and replacing one that cannot be used: another
	 * version, another root, or a damaged file. `file` null, or a file that cannot be created, gives a store
	 * that keeps its pages in memory; `onError` hears why.
	 */
	static open(
		file: string | null,
		root: string,
		sshRemoteId: string | null,
		onError: (error: unknown, what: string) => void
	): VaultPageStore {
		const store = new VaultPageStore(file, onError);
		if (!file) return store;
		const owner = JSON.stringify([root, sshRemoteId]);
		try {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			if (!store.connect(file, owner)) {
				removeCacheFiles(file);
				store.create(file, owner);
			}
			store.writable = true;
			removeOlderCaches(file);
			return store;
		} catch (error) {
			store.close();
			onError(error, 'open');
			return new VaultPageStore(null, onError);
		}
	}

	/** The cache file another process can read pages from, or null when every page is held in memory. */
	get sharedFile(): string | null {
		return this.db ? this.file : null;
	}

	/** The held form of a page, for a reader that has only the file; null when the file has it. */
	heldPage(pagePath: string): StoredPage | null {
		return this.held.get(pagePath) ?? null;
	}

	/** The file set and stars as last written, or null when no scan has finished on this store. */
	manifest(): VaultManifest | null {
		if (!this.db) return null;
		const row = this.db.prepare("SELECT value FROM meta WHERE key = 'manifest'").get() as
			| { value: Uint8Array }
			| undefined;
		return row ? (JSON.parse(unpackText(row.value)) as VaultManifest) : null;
	}

	/** The path of every page in the file. */
	paths(): string[] {
		if (!this.db) return [];
		return (this.db.prepare('SELECT path FROM pages').all() as { path: string }[]).map(
			(row) => row.path
		);
	}

	/** Store pages, replacing older versions of them. A page that cannot be written is held in memory. */
	put(pages: Iterable<[string, StoredPage]>): void {
		const batch = [...pages];
		if (batch.length === 0) return;
		const written = this.write('pages', (db) => {
			const insert = db.prepare(
				`INSERT OR REPLACE INTO pages (path, ${HEAD_COLUMNS}, lists) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
			);
			for (const [pagePath, page] of batch) {
				insert.run(
					pagePath,
					page.size,
					page.mtime,
					page.ctime,
					page.oversized ? 1 : 0,
					page.listCount,
					page.taskCount,
					page.head,
					page.lists
				);
			}
		});
		for (const [pagePath, page] of batch) this.hold(pagePath, written ? null : page);
	}

	remove(paths: Iterable<string>): void {
		const batch = [...paths];
		if (batch.length === 0) return;
		for (const pagePath of batch) this.held.delete(pagePath);
		this.write('removed pages', (db) => {
			const remove = db.prepare('DELETE FROM pages WHERE path = ?');
			for (const pagePath of batch) remove.run(pagePath);
		});
	}

	/** Write the file set and stars. A store without one is scanned from nothing at the next open. */
	putManifest(manifest: VaultManifest): void {
		this.write('manifest', (db) =>
			db
				.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('manifest', ?)")
				.run(packText(JSON.stringify(manifest)))
		);
	}

	/** Drop everything stored, so a store whose contents did not load starts over. */
	clear(): void {
		this.held.clear();
		this.write('reset', (db) =>
			db.exec("DELETE FROM pages; DELETE FROM meta WHERE key != 'owner'")
		);
	}

	/** One transaction. False when the file takes no writes; the first failure turns them off and reports. */
	private write(what: string, run: (db: Database.Database) => void): boolean {
		if (!this.db || !this.writable) return false;
		try {
			this.db.transaction(run)(this.db);
			return true;
		} catch (error) {
			this.writable = false;
			this.onError(error, `write ${what}`);
			return false;
		}
	}

	/** Open an existing file. False when there is none, or it is not a usable cache of `owner`. */
	private connect(file: string, owner: string): boolean {
		if (!fs.existsSync(file)) return false;
		try {
			this.db = new Database(file);
			this.configure(this.db);
			if (this.db.pragma('user_version', { simple: true }) === DATAVIEW_INDEX_CACHE_VERSION) {
				const row = this.db.prepare("SELECT value FROM meta WHERE key = 'owner'").get() as
					| { value: string }
					| undefined;
				if (row?.value === owner) return true;
			}
		} catch (error) {
			this.onError(error, 'read');
		}
		this.db?.close();
		this.db = null;
		return false;
	}

	private create(file: string, owner: string): void {
		this.db = new Database(file);
		this.configure(this.db);
		this.db.exec(
			`CREATE TABLE meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID;
			CREATE TABLE pages (
				path TEXT PRIMARY KEY,
				size REAL NOT NULL,
				mtime REAL NOT NULL,
				ctime REAL NOT NULL,
				oversized INTEGER NOT NULL,
				list_count INTEGER NOT NULL,
				task_count INTEGER NOT NULL,
				head BLOB NOT NULL,
				lists BLOB
			);`
		);
		this.db.prepare("INSERT INTO meta (key, value) VALUES ('owner', ?)").run(owner);
		this.db.pragma(`user_version = ${DATAVIEW_INDEX_CACHE_VERSION}`);
	}

	/** WAL, so the query worker reads while main writes. A cache need not survive a power cut intact. */
	private configure(db: Database.Database): void {
		db.pragma('journal_mode = WAL');
		db.pragma('synchronous = NORMAL');
	}
}

function removeCacheFiles(file: string): void {
	for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
}

/** Version 2 kept a folder of JSON shards at the same name, version 1 a single JSON file. */
function removeOlderCaches(file: string): void {
	const base = file.replace(/\.sqlite$/, '');
	fs.rmSync(`${base}.json`, { force: true });
	// Hundreds of megabytes in up to 257 files: not on the main thread. A failure leaves it for the next open.
	fs.rm(base, { recursive: true, force: true }, () => undefined);
}

/** Delete a root's cache (a rebuild). The index that owned it must be closed. */
export async function deleteVaultCache(cachePath: string): Promise<void> {
	removeCacheFiles(cachePath);
	removeOlderCaches(cachePath);
}
