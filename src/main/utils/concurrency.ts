/**
 * Bounded-concurrency helpers for fan-out work, primarily SSH-backed reads.
 *
 * Background: OpenSSH's default `MaxStartups` is 10:30:100 - past 10 unauthenticated
 * connections, sshd starts probabilistically dropping new attempts. Listing N remote
 * sessions naively via `Promise.all(sessions.map(...))` opens N×K simultaneous
 * connections (where K is the number of SSH calls per session) and silently loses
 * results once it crosses that threshold. Capping concurrency well below 10 keeps
 * the burst safe across providers.
 */

/**
 * Cap on parallel per-session SSH reads when listing remote sessions. Must stay
 * well below OpenSSH's default `MaxStartups` threshold (10 unauthenticated
 * connections before drops begin) so pages with many sessions don't silently
 * lose entries to rejected connections.
 */
export const REMOTE_SESSION_READ_CONCURRENCY = 6;

/**
 * Cap on parallel per-session local filesystem reads when listing sessions.
 * An unbounded `Promise.all` over a large history folder holds an open file
 * descriptor per in-flight read and can brush against fd limits; libuv's
 * threadpool serializes past ~4 ops anyway, so a modest cap costs nothing.
 */
export const LOCAL_SESSION_READ_CONCURRENCY = 16;

/**
 * Cap on parallel whole-transcript reads that are parsed in memory (the global
 * stats scan). Lower than `LOCAL_SESSION_READ_CONCURRENCY` because each worker
 * holds an entire transcript as a string, and a single one can run to hundreds
 * of MB; the parse itself is synchronous on the main thread, so more workers
 * would only overlap the I/O, which four already saturates.
 */
export const LOCAL_SESSION_PARSE_CONCURRENCY = 4;

/**
 * Cap on parallel local filesystem deletes when removing a multi-selection.
 *
 * Deleting sequentially costs one full renderer->main round trip plus one
 * `stat` per file; on a slow volume (a network share or an external disk) that
 * per-file latency dominates, and 125 files took over 30 seconds (issue #1423).
 * Overlapping the deletes hides that latency. The cap keeps a large selection
 * from flooding libuv's threadpool and starving unrelated filesystem work in
 * the main process, and past ~16 the threadpool serializes anyway.
 */
export const LOCAL_FILE_DELETE_CONCURRENCY = 16;

/**
 * Map `items` with a bounded concurrency.
 *
 * Spawns up to `limit` workers that pull from a shared cursor; results are
 * placed back into the original index positions so the output matches the
 * input ordering even when individual tasks finish out of order.
 */
export async function mapWithConcurrency<T, R>(
	items: T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let cursor = 0;
	const workerCount = Math.min(Math.max(1, limit), items.length);
	const workers = Array.from({ length: workerCount }, async () => {
		while (true) {
			const index = cursor++;
			if (index >= items.length) return;
			results[index] = await fn(items[index], index);
		}
	});
	await Promise.all(workers);
	return results;
}

/**
 * An async semaphore: at most `max` tasks hold a slot at once, and the rest
 * wait in arrival order. Use it where the work arrives over time (a request per
 * call) rather than as one list, which {@link mapWithConcurrency} covers.
 */
export class ConcurrencyLimiter {
	private inFlight = 0;
	private readonly waiters: Array<() => void> = [];

	constructor(private readonly max: number) {}

	async acquire(): Promise<void> {
		if (this.inFlight < this.max) {
			this.inFlight++;
			return;
		}
		await new Promise<void>((resolve) => {
			this.waiters.push(resolve);
		});
	}

	release(): void {
		// Hand the slot straight to the next waiter. Freeing it first would let a
		// caller that arrives before the waiter resumes take it too, one over `max`.
		const next = this.waiters.shift();
		if (next) next();
		else this.inFlight--;
	}

	/** Run `task` once a slot is free, and free the slot when it settles. */
	async run<T>(task: () => Promise<T>): Promise<T> {
		await this.acquire();
		try {
			return await task();
		} finally {
			this.release();
		}
	}
}

/**
 * Yield to the event loop once. Long synchronous work in the main process (a
 * parse loop, a scan over many stores) calls this between batches so IPC and
 * timers get a turn and the app stays responsive.
 */
export function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Let callers that ask for the same thing at the same time share one run.
 * Nothing is cached: the entry goes when the run settles, and the next caller
 * starts a new one.
 */
export function createSingleFlight<T>(): (key: string, start: () => Promise<T>) => Promise<T> {
	const running = new Map<string, Promise<T>>();
	return (key, start) => {
		const current = running.get(key);
		if (current) return current;
		const run = start().finally(() => running.delete(key));
		running.set(key, run);
		return run;
	};
}
