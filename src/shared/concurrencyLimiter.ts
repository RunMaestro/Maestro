/**
 * An async semaphore: at most `max` tasks hold a slot at once, and the rest
 * wait in arrival order. Use it where the work arrives over time (a request per
 * call) rather than as one list, which `mapWithConcurrency()` (`src/main/utils/concurrency.ts`) covers.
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
