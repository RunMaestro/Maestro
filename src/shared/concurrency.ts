/**
 * Bounded-concurrency fan-out for both processes.
 *
 * It lives in `shared/` rather than beside the main-process caps in
 * `src/main/utils/concurrency.ts` because the renderer needs it too: a renderer
 * `Promise.all` over IPC reads starts one main-process handler per item at the
 * same moment, so a large folder turns one call site into thousands of
 * simultaneous file reads. `src/main/utils/concurrency.ts` re-exports it, so
 * every main-process caller keeps its existing import. Same hoist as
 * `createKeyedWriteQueue` in `src/shared/keyedWriteQueue.ts`.
 */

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
