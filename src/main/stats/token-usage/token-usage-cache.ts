/**
 * Token-Usage Cache
 *
 * Disk-backed (with in-memory hot path) cache of per-session token breakdowns
 * for the Cost & Tokens dashboard. Each agent's session storage parses its
 * transcript into per-session (and per-model) token totals; that parse is the
 * expensive step once a machine accumulates thousands of sessions, so we cache
 * the derived {@link SessionTokenBreakdown} keyed by a cheap source fingerprint.
 *
 * Cache invalidation is per-session: the fingerprint is the session's
 * `modifiedAt` + `sizeBytes` (from `AgentSessionInfo`). When a session grows or
 * is touched, its fingerprint changes and the accessor re-derives just that
 * session; every unchanged session is served from cache. This mirrors the
 * fingerprint approach in `history-bucket-cache.ts`.
 *
 * Note: the enumeration step (`listSessions`) still reads a project's files as a
 * unit - there is no uniform, cheap per-file change signal across the five
 * agents. The accessor pairs this cache with a short in-memory TTL and
 * stale-while-revalidate at the IPC layer so the UI stays instant; this cache is
 * what makes a cold restart cheap (unchanged sessions are never re-derived).
 */

import * as fsp from 'fs/promises';
import * as path from 'path';
import { app } from 'electron';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { atomicWriteFile } from '../../utils/atomic-json-store';
import type { SessionTokenBreakdown } from '../../../shared/tokenUsage';

const LOG_CONTEXT = '[TokenUsageCache]';
const PERSIST_DEBOUNCE_MS = 50;

/**
 * Bump to invalidate every persisted entry (e.g. when the breakdown shape
 * changes, or when the DERIVATION changes for files whose fingerprint won't).
 * v2 added `accountKey` to `SessionTokenBreakdown`; v3 added `origin`; v4 fixed
 * Codex token accounting (its cumulative `total_token_usage` was being summed)
 * and added OpenAI pricing, neither of which touches a transcript's mtime or
 * size, so the fingerprint alone would keep serving the old numbers forever.
 * v5 counts Claude usage once per API response rather than once per JSONL line
 * (each content block repeats its response's usage), the same kind of fix.
 * v6 prices a session's subagent transcripts into it.
 * v7 carries per-call token speed buckets (`speed`).
 * v8 reads Grok session totals from usage.json; every Grok session cached
 * before that holds zeros under an unchanged fingerprint.
 * v9 stores Codex input as fresh tokens only (cached reads were counted inside
 * it AND in `cacheReadTokens`, so every Codex total counted them twice). main
 * shipped that fix as its v8, the number rc gave the Grok fix, so both caches
 * stamped v8 are stale for one of the two and v9 drops them all.
 * v10 per-model buckets name their 1-hour cache writes (`cacheCreation1hTokens`),
 * so `withCurrentPrices` can price a cached session again at today's table; a
 * v9 bucket cannot be, and would keep the price it was parsed at forever.
 * main shipped its 1-hour cache-write repricing as its v9; v10 covers it, since
 * every cached session is priced again at today's table.
 * v11 counts Codex cache writes in `cacheCreationTokens` instead of as input.
 * v12 counts Copilot cache reads and writes once: both were inside the input too.
 */
export const TOKEN_USAGE_CACHE_VERSION = 12;

/** One cached session: the fingerprint it was derived at plus the derived breakdown. */
interface CachedSession {
	fingerprint: string;
	breakdown: SessionTokenBreakdown;
}

/** On-disk shape. */
interface TokenUsageCacheFile {
	version: number;
	savedAt: number;
	sessions: Record<string, CachedSession>;
}

// The keys live in a module with no Electron import, so a plain-Node host can share them.
export { sessionFingerprint, tokenCacheKey } from './token-usage-keys';

/**
 * In-memory map backed by a single JSON file under `userData`. Lazy-loaded on
 * first access; writes are batched via {@link persist}.
 */
export class TokenUsageCache {
	private readonly mem = new Map<string, CachedSession>();
	private readonly filePath: string;
	private loaded = false;
	private dirty = false;
	private persistTimer: ReturnType<typeof setTimeout> | null = null;
	private pendingWaiters: Array<() => void> = [];
	private writeInFlight: Promise<void> | null = null;

	constructor(filePath?: string) {
		this.filePath = filePath ?? path.join(app.getPath('userData'), 'token-usage-cache.json');
	}

	/** Load the cache from disk once. Safe to call repeatedly. */
	async load(): Promise<void> {
		if (this.loaded) return;
		this.loaded = true;
		try {
			const raw = await fsp.readFile(this.filePath, 'utf-8');
			const parsed = JSON.parse(raw) as TokenUsageCacheFile;
			if (parsed.version !== TOKEN_USAGE_CACHE_VERSION || !parsed.sessions) {
				logger.debug('Cache version mismatch; starting empty', LOG_CONTEXT);
				return;
			}
			for (const [key, entry] of Object.entries(parsed.sessions)) {
				this.mem.set(key, entry);
			}
			logger.debug(`Loaded ${this.mem.size} cached session breakdowns`, LOG_CONTEXT);
		} catch (error) {
			// Missing file on first run is expected; anything else is worth a breadcrumb.
			if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
				void captureException(error);
			}
		}
	}

	/** Return the cached entry for a session if its fingerprint still matches. */
	get(key: string, fingerprint: string): SessionTokenBreakdown | undefined {
		const entry = this.mem.get(key);
		return entry && entry.fingerprint === fingerprint ? entry.breakdown : undefined;
	}

	/** Store a freshly derived breakdown for a session. */
	set(key: string, fingerprint: string, breakdown: SessionTokenBreakdown): void {
		this.mem.set(key, { fingerprint, breakdown });
		this.dirty = true;
	}

	/**
	 * Drop cache entries whose key is not in `liveKeys` (sessions deleted on disk),
	 * so the file doesn't grow unbounded. Returns the number pruned.
	 */
	prune(liveKeys: Set<string>): number {
		let pruned = 0;
		for (const key of this.mem.keys()) {
			if (!liveKeys.has(key)) {
				this.mem.delete(key);
				pruned++;
			}
		}
		if (pruned > 0) this.dirty = true;
		return pruned;
	}

	/**
	 * Persist to disk if anything changed since the last write.
	 * Coalesces bursty callers within a short debounce window into a single
	 * atomic write; resolves once that write has landed on disk.
	 */
	async persist(): Promise<void> {
		if (!this.dirty && !this.persistTimer && !this.writeInFlight) return;
		if (!this.dirty && this.writeInFlight && !this.persistTimer) {
			await this.writeInFlight;
			return;
		}

		return new Promise<void>((resolve) => {
			this.pendingWaiters.push(resolve);
			if (this.persistTimer) {
				clearTimeout(this.persistTimer);
			}
			const timer = setTimeout(() => {
				if (this.persistTimer === timer) {
					this.persistTimer = null;
				}
				void this.flushPersist();
			}, PERSIST_DEBOUNCE_MS);
			if (typeof timer.unref === 'function') {
				timer.unref();
			}
			this.persistTimer = timer;
		});
	}

	private async flushPersist(): Promise<void> {
		const waiters = this.pendingWaiters;
		this.pendingWaiters = [];

		const run = async (): Promise<void> => {
			if (this.writeInFlight) {
				await this.writeInFlight;
			}
			while (this.dirty) {
				this.dirty = false;
				const payload: TokenUsageCacheFile = {
					version: TOKEN_USAGE_CACHE_VERSION,
					savedAt: Date.now(),
					sessions: Object.fromEntries(this.mem),
				};
				try {
					await atomicWriteFile(this.filePath, JSON.stringify(payload));
				} catch (error) {
					this.dirty = true;
					void captureException(error);
					break;
				}
			}
		};

		const inFlight = run();
		this.writeInFlight = inFlight;
		try {
			await inFlight;
		} finally {
			if (this.writeInFlight === inFlight) {
				this.writeInFlight = null;
			}
			for (const resolve of waiters) {
				resolve();
			}
		}
	}
}

let singleton: TokenUsageCache | null = null;

/** Shared cache instance for the token-usage accessor. */
export function getTokenUsageCache(): TokenUsageCache {
	if (!singleton) singleton = new TokenUsageCache();
	return singleton;
}

/** Test seam: swap or reset the singleton. */
export function setTokenUsageCacheForTest(cache: TokenUsageCache | null): void {
	singleton = cache;
}
