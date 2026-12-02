/** Stop awaiting a draft operation when its owning request expires or is cancelled. */
export async function untilMemoryDraftStops<T>(
	signal: AbortSignal,
	run: () => Promise<T>
): Promise<T> {
	signal.throwIfAborted();
	let abort!: () => void;
	const stopped = new Promise<never>((_, reject) => {
		abort = () => reject(signal.reason);
		signal.addEventListener('abort', abort, { once: true });
	});
	try {
		return await Promise.race([run(), stopped]);
	} finally {
		signal.removeEventListener('abort', abort);
	}
}
