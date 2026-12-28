/**
 * The Dataview index for ONE vault root (M2, D2, DV-3). It implements the vendored `FullIndex` contract, so
 * the vendored source resolver, query engine, and `PageMetadata.serialize` run against it unchanged. The
 * in-memory members come from the shared `PageIndex` (`src/shared/dataview/pageIndex.ts`), which the
 * DataviewJS guest builds from a snapshot too, so a source matches the same pages in both:
 *
 * - `pages`: path to `PageMetadata`, built by `parsePage` (M1, the vendored parser, then M3 link resolution).
 * - `tags`: path to its tags plus their parent tags (`fullTags()`), with a case-insensitive inverse.
 * - `links`: path to its outlink paths; the inverse is the inlink index (`file.inlinks`).
 * - `prefix`: the folder index over every vault file, any extension.
 * - `metadataCache`, `vault`, `csv`, `starred`: the Obsidian services the engine reaches for.
 *
 * This class adds what only main has: file access through a `VaultFs` (so a local root and an SSH root index
 * the same way), the page store on disk, and the watcher or poller. It holds each page's fields, tags, and
 * links. List items stay in the store (`StoredPageIndex`), so the index of a vault costs a fraction of it.
 *
 * Freshness (DV-5, M4, M5): `open()` serves the disk cache at once and reconciles in the background,
 * re-parsing only pages whose `mtime` or `size` changed. A local root is then watched with chokidar (one
 * batch per 250 ms burst); a remote root is reconciled every 30 s. Every update, whatever its source, runs
 * one at a time and swaps in as ONE change. A page's links resolve again whenever a file they could name
 * appears or vanishes. See docs/agent-guides/DATAVIEW.md (section 2, "The `FullIndex` contract" and M2).
 */

import * as crypto from 'crypto';
import {
	VaultPaths,
	createLinkResolver,
	encodeSandboxSnapshotPages,
	isMarkdownPagePath,
	linkPathKey,
	linkTargetKeys,
	parseRawPage,
	starredPathsFromBookmarks,
	type DataviewWatchMode,
	type LinkResolver,
	type PageMetadata,
	type PageParseWarning,
	type SandboxSnapshotPayload,
} from '../../shared/dataview';
import {
	LOCAL_SESSION_READ_CONCURRENCY,
	mapWithConcurrency,
	yieldToEventLoop,
} from '../utils/concurrency';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import { StoredPageIndex } from './stored-page-index';
import {
	VaultPageStore,
	dataviewCachePath,
	encodeStoredPage,
	type StoredPage,
	type StoredPageHead,
	type StoredPageInfo,
	type VaultManifest,
} from './vault-cache';
import {
	VAULT_BOOKMARKS_PATH,
	isIndexedVaultPath,
	type VaultEntryStat,
	type VaultFileStat,
	type VaultFs,
} from './vault-fs';
import {
	DATAVIEW_JS_LIST_ITEM_BYTES,
	DATAVIEW_JS_SNAPSHOT_LIST_BUDGET_BYTES,
} from '../../shared/dataview/sandboxHost';
import type { QueryMirrorPage, QueryMirrorPaths } from './query-worker-protocol';
import { VAULT_MARKER_DIR } from './vault-root';
import { createVaultWatcher, type VaultWatcher } from './vault-watcher';

const LOG_CONTEXT = 'Dataview';

/** Files parsed per batch. The index yields to the event loop between batches so IPC keeps flowing. */
export const DATAVIEW_PARSE_BATCH_SIZE = 16;

/**
 * Pages larger than this are indexed with their `file.*` fields only (name, path, size, times): their
 * text is never read, so one huge export cannot stall the main thread.
 */
export const DATAVIEW_MAX_INDEXED_FILE_BYTES = 2 * 1024 * 1024;

/** Pages re-resolved per batch (decode the cached parse, resolve links) between event-loop yields. */
export const DATAVIEW_FINISH_BATCH_SIZE = 256;

/** How often a remote root is reconciled by `mtime` and `size`, since chokidar cannot watch over SSH. */
export const DATAVIEW_REMOTE_POLL_MS = 30 * 1000;

/** Changes to the file set or the stars within this window share one manifest write. */
export const DATAVIEW_CACHE_WRITE_DEBOUNCE_MS = 1000;

/** How the index learns about changes after `open()`. */
export type VaultWatchMode = DataviewWatchMode;

/** One index change: the new revision and every page path whose data may differ. */
export interface VaultIndexChange {
	revision: number;
	changedPaths: string[];
}

export type VaultIndexListener = (change: VaultIndexChange) => void;

/**
 * One commit as a query worker mirrors it (`query-runner.ts`): what the update set, finished again, or
 * removed. `seq` counts every commit, including one that left the revision where it was (a file that no
 * page links to appeared), so a mirror can tell a commit it already holds from one it lacks.
 */
export interface VaultIndexCommit {
	seq: number;
	revision: number;
	/** The new file set, when it changed (always for {@link VaultIndex.mirrorState}). */
	paths?: QueryMirrorPaths;
	/** The store file the mirror reads pages from; null when every page comes with the commit. */
	store: string | null;
	/** Pages set or finished again. */
	set: QueryMirrorPage[];
	removed: string[];
	stars: string[];
}

export type VaultIndexCommitListener = (commit: VaultIndexCommit) => void;

/** What the last full scan (a reconcile against the whole file system) did. */
export interface VaultScanStats {
	pageCount: number;
	/** Pages read and parsed by this scan; every other page was unchanged and kept. */
	parsedCount: number;
	/** Pages indexed with `file.*` fields only because they exceed {@link DATAVIEW_MAX_INDEXED_FILE_BYTES}. */
	oversizedCount: number;
	/** Pages whose read failed (deleted mid-scan, permissions); they keep what the index had, if anything. */
	failedCount: number;
	durationMs: number;
	finishedAt: number;
}

export interface VaultIndexOptions {
	/** Receives parse warnings (invalid frontmatter and similar). Defaults to a debug log line. */
	onWarning?: (warning: PageParseWarning) => void;
	/** The folder holding cache files (`<userData>/dataview-cache`). Without it nothing is kept on disk. */
	cacheDir?: string;
	/** Whether `open()` starts the watcher (local) or the poller (remote). Defaults to true. */
	watch?: boolean;
}

/** One page read and parsed, or loaded: what the index remembers of it, and the page with its links resolved. */
interface ParsedPage {
	entry: StoredPageInfo;
	page: PageMetadata;
}

/** One update, ready to swap in. */
interface IndexUpdate {
	paths: VaultPaths;
	resolver: LinkResolver;
	parsed: Map<string, ParsedPage>;
	removed: Set<string>;
	stars: Set<string>;
	/** Write the cache afterwards. False when the update IS the cache. */
	persist: boolean;
}

export class VaultIndex extends StoredPageIndex {
	/** Stats of the last finished full scan, or null before the first one. */
	lastScan: VaultScanStats | null = null;
	/** Whether `open()` served the disk cache instead of waiting for a scan. */
	cacheHit = false;
	/** The cache file of this root, or null when the index keeps nothing on disk. */
	readonly cachePath: string | null;

	/** Every page's fingerprint and list counts. The pages themselves are in the store. */
	private readonly entries = new Map<string, StoredPageInfo>();
	/** Opened with the index, since opening it reads the disk. */
	private storeInstance: VaultPageStore | null = null;
	/** The last {@link jsSnapshotPayload}: every `dataviewjs` block of a note asks for one, at one revision. */
	private payloadMemo: Promise<SandboxSnapshotPayload> | null = null;
	/** {@link fingerprint} of the state after commit `seq`. */
	private fingerprintMemo: { seq: number; value: string } | null = null;
	private readonly listeners = new Set<VaultIndexListener>();
	private readonly commitListeners = new Set<VaultIndexCommitListener>();
	/** Commits so far ({@link VaultIndexCommit.seq}). */
	private commitSeq = 0;
	private readonly onWarning: (warning: PageParseWarning) => void;
	private readonly watchEnabled: boolean;
	/** Every update (open, scan, watcher batch) chains here, so two never interleave. */
	private updates: Promise<void> = Promise.resolve();
	private scanInFlight: Promise<VaultScanStats> | null = null;
	private opening: Promise<void> | null = null;
	private watcher: VaultWatcher | null = null;
	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private cacheWriteTimer: ReturnType<typeof setTimeout> | null = null;
	/** Whether the file set or the stars changed since the manifest was last written. */
	private manifestDirty = false;
	private disposed = false;

	constructor(
		readonly fs: VaultFs,
		options: VaultIndexOptions = {}
	) {
		super((path) => fs.readText(path));
		this.cachePath = options.cacheDir
			? dataviewCachePath(options.cacheDir, fs.root, fs.sshRemoteId)
			: null;
		this.watchEnabled = options.watch ?? true;
		this.onWarning =
			options.onWarning ??
			((warning) =>
				logger.debug(
					`Dataview parse warning in ${warning.path}:${warning.line + 1}: ${warning.message}`,
					LOG_CONTEXT
				));
	}

	protected get store(): VaultPageStore {
		this.storeInstance ??= VaultPageStore.open(
			this.cachePath,
			this.root,
			this.fs.sshRemoteId,
			(error, what) => {
				logger.warn(
					`Dataview index cache of ${this.root}: ${what} failed: ${String(error)}`,
					LOG_CONTEXT
				);
				// A file that does not read is replaced by a scan; one that cannot be written is a real problem.
				if (what !== 'read') {
					void captureException(error, { operation: 'dataview:pageStore', what, root: this.root });
				}
			}
		);
		return this.storeInstance;
	}

	/** The vault root as the platform spells it. */
	get root(): string {
		return this.fs.root;
	}

	/** How changes reach the index now: a chokidar watcher, the remote poll, or nothing yet. */
	get watchMode(): VaultWatchMode {
		if (this.watcher) return 'chokidar';
		return this.pollTimer ? 'poll' : 'none';
	}

	/** Resolves once the watcher has finished its initial walk (at once when there is no watcher). */
	get watcherReady(): Promise<void> {
		return this.watcher?.ready ?? Promise.resolve();
	}

	/** Subscribe to index changes. Returns the unsubscribe function. */
	onChange(listener: VaultIndexListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/**
	 * Subscribe to every commit, with the pages it carried. Listeners run synchronously inside the commit,
	 * before the change listeners, so a mirror always hears of a commit before anyone can query its result.
	 * Returns the unsubscribe function.
	 */
	onCommit(listener: VaultIndexCommitListener): () => void {
		this.commitListeners.add(listener);
		return () => {
			this.commitListeners.delete(listener);
		};
	}

	/**
	 * The whole index as one commit, for a mirror starting from nothing. It names the pages; the mirror reads
	 * them from the store.
	 */
	mirrorState(): VaultIndexCommit {
		return {
			seq: this.commitSeq,
			revision: this.revision,
			paths: { files: this.prefix.allFiles(), folders: this.prefix.allFolders() },
			store: this.store.sharedFile,
			set: this.mirrorPages(this.entries.keys()),
			removed: [],
			stars: [...this.stars],
		};
	}

	/**
	 * Make the index usable and keep it fresh (DV-5). With a valid disk cache the cached pages are served at
	 * once and a full reconcile runs in the background; without one, this waits for the first scan. Then the
	 * root is watched (local) or polled (remote). Concurrent calls share one open. Throws when the root
	 * cannot be listed and there is no cache; a later call tries again.
	 */
	open(): Promise<void> {
		if (!this.opening) {
			this.opening = this.runOpen().catch((error) => {
				this.opening = null;
				void this.stopWatching();
				throw error;
			});
		}
		return this.opening;
	}

	private async runOpen(): Promise<void> {
		const manifest = this.store.manifest();
		// Watch before the first scan, so a change made during it is applied right after it.
		this.startWatching();
		if (manifest && (await this.exclusive(() => this.installCache(manifest)))) {
			this.cacheHit = true;
			this.scan().catch((error) =>
				logger.warn(
					`Dataview could not reconcile ${this.root} after loading its cache: ${String(error)}`,
					LOG_CONTEXT
				)
			);
		} else {
			await this.scan();
		}
	}

	/**
	 * Reconcile the whole vault with the file system: list it, re-parse only the pages whose `mtime` or
	 * `size` differ from what the index holds, drop the pages that are gone, and swap the result in as ONE
	 * change (none when nothing differs). Concurrent calls share one scan. Throws when the root cannot be
	 * listed; a single unreadable page is counted and keeps what the index had.
	 */
	scan(): Promise<VaultScanStats> {
		if (!this.scanInFlight) {
			this.scanInFlight = this.exclusive(() => this.runScan()).finally(() => {
				this.scanInFlight = null;
			});
		}
		return this.scanInFlight;
	}

	/**
	 * Apply one batch of changed vault-relative paths (a watcher burst): stat each one, re-parse the pages
	 * whose fingerprint changed, and drop what is gone, a folder's pages included. Without a per-path stat
	 * (a remote root) this runs a full scan instead.
	 */
	applyChangedPaths(relPaths: string[]): Promise<void> {
		if (this.disposed || relPaths.length === 0) return Promise.resolve();
		if (!this.fs.stat) return this.scan().then(() => undefined);
		return this.exclusive(() => this.runPathBatch(relPaths));
	}

	/**
	 * Stop watching and polling, and write any pending cache change. Waits for the update in flight. The
	 * index keeps answering queries with what it has, but no longer changes.
	 */
	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		await this.stopWatching();
		await this.updates;
		if (this.cacheWriteTimer) clearTimeout(this.cacheWriteTimer);
		this.cacheWriteTimer = null;
		this.flushCache();
		this.storeInstance?.close();
		this.listeners.clear();
		this.commitListeners.clear();
	}

	/**
	 * Resolves once every update asked for so far has landed. Right after `open()` served the disk cache, that
	 * includes the reconcile with the file system, so what changed while the root was closed is in.
	 */
	settled(): Promise<void> {
		return this.updates;
	}

	/**
	 * What the index was built from, as one hash: every file's path, every page's `mtime` and `size`, and the
	 * stars. Unlike `revision`, it means the same after a restart, so an output kept on disk with it is current
	 * exactly while the vault still has it (the render cache). Memoized until the next commit.
	 */
	fingerprint(): string {
		if (this.fingerprintMemo?.seq !== this.commitSeq) {
			const hash = crypto.createHash('sha1');
			for (const path of this.prefix.allFiles().sort()) {
				const entry = this.entries.get(path);
				hash.update(entry ? `${path}\0${entry.mtime}\0${entry.size}\n` : `${path}\n`);
			}
			for (const path of [...this.stars].sort()) hash.update(`*${path}\n`);
			this.fingerprintMemo = { seq: this.commitSeq, value: hash.digest('hex') };
		}
		return this.fingerprintMemo.value;
	}

	/**
	 * The index as a DataviewJS run sees it (D4), as the payload a guest receives (`dataview:jsSnapshot`): every
	 * file, folder, and star, and each page's raw parse, from which the guest rebuilds the index the way
	 * {@link installCache} does. Encoded once per index state, straight from the stored text, in batches that
	 * yield to the event loop, so a large vault neither stalls main nor fills its heap. A page an update
	 * changes meanwhile goes out in its newer form; that update's change event runs the block again.
	 */
	jsSnapshotPayload(): Promise<SandboxSnapshotPayload> {
		return (this.payloadMemo ??= this.encodeJsSnapshot());
	}

	private encodeJsSnapshot(): Promise<SandboxSnapshotPayload> {
		// Admit pages smallest first, so one huge page cannot crowd out a thousand ordinary ones.
		const bySize = [...this.entries].sort((a, b) => a[1].listCount - b[1].listCount);
		const kept = new Set<string>();
		let spent = 0;
		let omittedPages = 0;
		for (const [path, { listCount }] of bySize) {
			const cost = listCount * DATAVIEW_JS_LIST_ITEM_BYTES;
			if (cost > 0 && spent + cost > DATAVIEW_JS_SNAPSHOT_LIST_BUDGET_BYTES) {
				omittedPages++;
				continue;
			}
			spent += cost;
			kept.add(path);
		}
		if (omittedPages > 0) {
			logger.warn(
				`DataviewJS snapshot of ${this.root} omitted the tasks and lists of ${omittedPages} of ${this.entries.size} pages (budget ${DATAVIEW_JS_SNAPSHOT_LIST_BUDGET_BYTES} bytes)`,
				LOG_CONTEXT
			);
		}
		const paths = [...this.entries.keys()];
		return encodeSandboxSnapshotPages(
			{
				revision: this.revision,
				files: this.prefix.allFiles(),
				folders: this.prefix.allFolders(),
				stars: [...this.stars],
				...(omittedPages > 0 ? { omittedListPages: omittedPages } : {}),
			},
			paths.length,
			(i) => this.store.pageText(paths[i], kept.has(paths[i])),
			yieldToEventLoop
		);
	}

	/** Write the file set and stars now if they changed since the last write. Pages are written as they are parsed. */
	flushCache(): void {
		if (!this.manifestDirty) return;
		this.manifestDirty = false;
		this.store.putManifest({
			files: this.prefix.allFiles(),
			folders: this.prefix.allFolders(),
			stars: [...this.stars],
		});
	}

	/** What a mirror needs of each page: its path, and the page itself when the store file does not have it. */
	private mirrorPages(paths: Iterable<string>): QueryMirrorPage[] {
		return Array.from(paths, (path) => {
			const page = this.store.heldPage(path);
			return page ? { path, page } : { path };
		});
	}

	private exclusive<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.updates.then(fn);
		this.updates = run.then(
			() => undefined,
			() => undefined
		);
		return run;
	}

	private startWatching(): void {
		if (!this.watchEnabled || this.disposed || this.watcher || this.pollTimer) return;
		if (this.fs.sshRemoteId) {
			this.pollTimer = setInterval(() => {
				this.scan().catch((error) =>
					logger.warn(`Dataview could not poll ${this.root}: ${String(error)}`, LOG_CONTEXT)
				);
			}, DATAVIEW_REMOTE_POLL_MS);
			this.pollTimer.unref?.();
			return;
		}
		this.watcher = createVaultWatcher({
			root: this.root,
			onChange: (relPaths) => {
				this.applyChangedPaths(relPaths).catch((error) =>
					logger.warn(
						`Dataview could not apply changes under ${this.root}: ${String(error)}`,
						LOG_CONTEXT
					)
				);
			},
			onError: (error) =>
				logger.warn(`Dataview watcher error under ${this.root}: ${String(error)}`, LOG_CONTEXT),
		});
	}

	private async stopWatching(): Promise<void> {
		if (this.pollTimer) clearInterval(this.pollTimer);
		this.pollTimer = null;
		const watcher = this.watcher;
		this.watcher = null;
		await watcher?.close();
	}

	/**
	 * Serve the stored pages, finished against the stored file set. False when they do not load (a damaged
	 * file): the store is emptied, and the caller scans the vault instead.
	 */
	private async installCache(manifest: VaultManifest): Promise<boolean> {
		const paths = new VaultPaths(manifest.files, manifest.folders);
		const resolver = createLinkResolver(paths.allFiles());
		const parsed = new Map<string, ParsedPage>();
		try {
			await this.forEachBatch(this.store.paths(), DATAVIEW_FINISH_BATCH_SIZE, (path) => {
				const stored = this.store.head(path);
				if (stored) parsed.set(path, this.loadPage(path, stored, resolver));
			});
		} catch (error) {
			logger.warn(
				`Dataview discarded an unreadable cache for ${this.root}: ${String(error)}`,
				LOG_CONTEXT
			);
			this.store.clear();
			return false;
		}
		this.commit({
			paths,
			resolver,
			parsed,
			removed: new Set(),
			stars: new Set(manifest.stars),
			persist: false,
		});
		return true;
	}

	private loadPage(path: string, stored: StoredPageHead, resolver: LinkResolver): ParsedPage {
		const { size, mtime, ctime, oversized, listCount, taskCount } = stored;
		return {
			entry: { size, mtime, ctime, oversized, listCount, taskCount },
			page: this.finishStoredPage(path, stored, resolver),
		};
	}

	private async runScan(): Promise<VaultScanStats> {
		const startedAt = Date.now();
		const listing = await this.fs.list();

		// Links resolve against the new file set, so a page linking to a file added since the last scan
		// resolves on this pass.
		const paths = new VaultPaths(listing.files, listing.folders);
		const resolver = createLinkResolver(paths.allFiles());
		const stale = [...listing.stats].filter(([path, stat]) => !this.isFresh(path, stat));
		const removed = new Set([...this.entries.keys()].filter((path) => !listing.stats.has(path)));

		const { parsed, failedCount } = await this.parseAll(stale, resolver);
		const stars = await this.readStars();
		this.csvCache.clear();
		await this.finishAndCommit({ paths, resolver, parsed, removed, stars, persist: true });

		let oversizedCount = 0;
		for (const entry of this.entries.values()) if (entry.oversized) oversizedCount++;
		const finishedAt = Date.now();
		this.lastScan = {
			pageCount: this.pages.size,
			parsedCount: parsed.size,
			oversizedCount,
			failedCount,
			durationMs: finishedAt - startedAt,
			finishedAt,
		};
		return this.lastScan;
	}

	private async runPathBatch(relPaths: string[]): Promise<void> {
		if (this.disposed || !this.fs.stat) return;
		const stat = this.fs.stat.bind(this.fs);
		const stats = await mapWithConcurrency(
			relPaths,
			LOCAL_SESSION_READ_CONCURRENCY,
			async (relPath): Promise<VaultEntryStat | null | undefined> => {
				try {
					return await stat(relPath);
				} catch (error) {
					// Unreadable right now (a lock, permissions): leave the path as the index has it.
					logger.debug(`Dataview could not stat ${relPath}: ${String(error)}`, LOG_CONTEXT);
					return undefined;
				}
			}
		);

		const paths = this.prefix.clone();
		const removed = new Set<string>();
		const stale: [string, VaultFileStat][] = [];
		let starsChanged = false;
		relPaths.forEach((relPath, i) => {
			const entry = stats[i];
			this.csvCache.delete(relPath);
			if (relPath === VAULT_BOOKMARKS_PATH || relPath === VAULT_MARKER_DIR) {
				starsChanged = true;
				return;
			}
			if (!isIndexedVaultPath(relPath) || entry === undefined) return;

			// A path that is gone, or that turned from a file into a folder, drops its old self first.
			if (entry === null || entry.kind === 'folder') {
				if (paths.hasFile(relPath)) {
					paths.removeFile(relPath);
					if (this.entries.has(relPath)) removed.add(relPath);
				} else if (entry === null && paths.nodeExists(relPath)) {
					const under = `${relPath}/`;
					for (const path of this.entries.keys()) if (path.startsWith(under)) removed.add(path);
					paths.removeFolder(relPath);
				}
				if (entry?.kind === 'folder') paths.addFolder(relPath);
				return;
			}
			paths.addFile(relPath);
			if (isMarkdownPagePath(relPath) && !this.isFresh(relPath, entry))
				stale.push([relPath, entry]);
		});

		const resolver = createLinkResolver(paths.allFiles());
		const { parsed } = await this.parseAll(stale, resolver);
		const stars = starsChanged ? await this.readStars() : this.stars;
		await this.finishAndCommit({ paths, resolver, parsed, removed, stars, persist: true });
	}

	/** Whether the index already holds `path` parsed at this `mtime` and `size`. */
	private isFresh(path: string, stat: VaultFileStat): boolean {
		const entry = this.entries.get(path);
		return !!entry && entry.mtime === stat.mtime && entry.size === stat.size;
	}

	/**
	 * Read, parse, and store pages in bounded batches, yielding between them so IPC keeps flowing. A page goes
	 * to the store before the commit that announces it, so whoever hears of it can read it.
	 */
	private async parseAll(
		pages: [string, VaultFileStat][],
		resolver: LinkResolver
	): Promise<{ parsed: Map<string, ParsedPage>; failedCount: number }> {
		const parsed = new Map<string, ParsedPage>();
		let failedCount = 0;
		for (let start = 0; start < pages.length; start += DATAVIEW_PARSE_BATCH_SIZE) {
			const batch = pages.slice(start, start + DATAVIEW_PARSE_BATCH_SIZE);
			const results = await Promise.all(batch.map(([path, stat]) => this.readAndParse(path, stat)));
			this.store.put(
				results.flatMap((page, i): [string, StoredPage][] => (page ? [[batch[i][0], page]] : []))
			);
			results.forEach((page, i) => {
				if (page === null) failedCount++;
				else parsed.set(batch[i][0], this.loadPage(batch[i][0], page, resolver));
			});
			await yieldToEventLoop();
		}
		return { parsed, failedCount };
	}

	/** Read one page and parse it; oversized pages skip the read. Null when the read fails. */
	private async readAndParse(path: string, stat: VaultFileStat): Promise<StoredPage | null> {
		const oversized = stat.size > DATAVIEW_MAX_INDEXED_FILE_BYTES;
		let content = '';
		if (!oversized) {
			try {
				content = await this.fs.readText(path);
			} catch (error) {
				logger.debug(`Dataview skipped unreadable page ${path}: ${String(error)}`, LOG_CONTEXT);
				return null;
			}
		}
		const raw = parseRawPage(
			{ path, content, ctime: stat.ctime, mtime: stat.mtime, size: stat.size },
			{ onWarning: this.onWarning }
		);
		// Only the encoded form leaves here: the raw page's strings are slices that keep the whole text alive.
		return encodeStoredPage(raw, { ...stat, oversized });
	}

	/**
	 * Re-resolve the unchanged pages a file-set change can affect, then commit. A link can only start or
	 * stop resolving to a file that shares its last path segment (`linkTargetKeys`), so only pages holding
	 * such a link are finished again, from the store.
	 */
	private async finishAndCommit(update: IndexUpdate): Promise<void> {
		const keys = new Set<string>();
		for (const path of update.paths.allFiles())
			if (!this.prefix.hasFile(path)) for (const key of linkTargetKeys(path)) keys.add(key);
		for (const path of this.prefix.allFiles())
			if (!update.paths.hasFile(path)) for (const key of linkTargetKeys(path)) keys.add(key);

		if (keys.size > 0) {
			const affected: string[] = [];
			for (const [path, page] of this.pages) {
				if (update.parsed.has(path) || update.removed.has(path)) continue;
				if (page.links.some((link) => keys.has(linkPathKey(link.path)))) affected.push(path);
			}
			await this.forEachBatch(affected, DATAVIEW_FINISH_BATCH_SIZE, (path) => {
				const stored = this.store.head(path);
				if (stored) update.parsed.set(path, this.loadPage(path, stored, update.resolver));
			});
		}
		this.commit(update, keys.size > 0);
	}

	/**
	 * Swap an update in, synchronously, so a query never sees half of it. The change names every page set
	 * or removed, every page whose inlinks moved with them, and every page whose star flipped.
	 */
	private commit(update: IndexUpdate, filesChanged = true): void {
		this.payloadMemo = null;
		const changed = new Set<string>();
		const noteLinkTargets = (path: string) => {
			for (const target of this.links.get(path)) changed.add(target);
		};

		for (const path of update.removed) {
			noteLinkTargets(path);
			this.unindexPage(path);
			this.entries.delete(path);
			changed.add(path);
		}
		if (update.persist) this.store.remove(update.removed);
		for (const [path, { entry, page }] of update.parsed) {
			noteLinkTargets(path);
			this.entries.set(path, entry);
			this.indexPage(path, page);
			noteLinkTargets(path);
			changed.add(path);
		}
		const flippedStars = [
			...[...update.stars].filter((path) => !this.stars.has(path)),
			...[...this.stars].filter((path) => !update.stars.has(path)),
		];
		for (const path of flippedStars) changed.add(path);

		this.prefix = update.paths;
		this.resolver = update.resolver;
		this.stars = update.stars;

		const changedPages = [...changed].filter(
			(path) => this.pages.has(path) || update.removed.has(path)
		);
		this.commitSeq += 1;
		if (this.commitListeners.size > 0) {
			this.emitCommit({
				seq: this.commitSeq,
				revision: changedPages.length > 0 ? this.revision + 1 : this.revision,
				...(filesChanged
					? { paths: { files: update.paths.allFiles(), folders: update.paths.allFolders() } }
					: {}),
				store: this.store.sharedFile,
				set: this.mirrorPages(update.parsed.keys()),
				removed: [...update.removed],
				stars: [...update.stars],
			});
		}
		if (changedPages.length > 0) this.touch(changedPages);
		if (update.persist && (filesChanged || flippedStars.length > 0)) this.manifestDirty = true;
		if (this.manifestDirty) this.scheduleCacheWrite();
	}

	/** Run `fn` over `items` in batches, yielding to the event loop between them. */
	private async forEachBatch<T>(items: T[], size: number, fn: (item: T) => void): Promise<void> {
		for (let start = 0; start < items.length; start += size) {
			for (const item of items.slice(start, start + size)) fn(item);
			if (start + size < items.length) await yieldToEventLoop();
		}
	}

	private scheduleCacheWrite(): void {
		if (!this.cachePath || this.cacheWriteTimer || this.disposed) return;
		this.cacheWriteTimer = setTimeout(() => {
			this.cacheWriteTimer = null;
			this.flushCache();
		}, DATAVIEW_CACHE_WRITE_DEBOUNCE_MS);
		this.cacheWriteTimer.unref?.();
	}

	/** The starred paths from `.obsidian/bookmarks.json`; empty when it is missing or malformed. */
	private async readStars(): Promise<Set<string>> {
		let text: string;
		try {
			text = await this.fs.readText(VAULT_BOOKMARKS_PATH);
		} catch {
			return new Set();
		}
		try {
			return starredPathsFromBookmarks(JSON.parse(text));
		} catch {
			return new Set();
		}
	}

	private emitCommit(commit: VaultIndexCommit): void {
		for (const listener of [...this.commitListeners]) {
			try {
				listener(commit);
			} catch (error) {
				logger.error(`Dataview commit listener failed: ${String(error)}`, LOG_CONTEXT);
			}
		}
	}

	/** Bump the revision and tell every listener which paths changed. */
	private touch(changedPaths: string[]): void {
		this.revision += 1;
		this.resolvedLinks = null;
		const change: VaultIndexChange = { revision: this.revision, changedPaths };
		for (const listener of [...this.listeners]) {
			try {
				listener(change);
			} catch (error) {
				// One broken subscriber must not starve the others; report it and keep going.
				logger.error(`Dataview change listener failed: ${String(error)}`, LOG_CONTEXT);
			}
		}
	}
}
