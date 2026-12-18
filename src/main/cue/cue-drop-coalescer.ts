/**
 * Coalesces a burst of repeated reports (queue overflow drops, their log lines)
 * into one report per key per window.
 *
 * The first report for a key goes out at once, so a single drop is as visible
 * as before. Further reports for that key inside the window are only counted,
 * and when the window ends one summary goes out with that count and the latest
 * payload. A trigger storm that drops 500k events then produces a few lines,
 * toasts and activity updates a minute, not 500k of each.
 */

export const CUE_DROP_COALESCE_WINDOW_MS = 5_000;

export interface CueDropCoalescer<T> {
	/** Report one occurrence for `key`. */
	record(key: string, payload: T): void;
	/** Emit every pending summary now and clear the windows. */
	flush(): void;
	/** Drop pending summaries and timers without emitting. */
	dispose(): void;
}

interface Window<T> {
	timer: ReturnType<typeof setTimeout>;
	suppressed: number;
	latest: T;
}

/**
 * @param emit Called with the payload and how many occurrences it stands for:
 *   1 for the leading report, the suppressed count for a window summary.
 */
export function createCueDropCoalescer<T>(
	emit: (payload: T, count: number) => void,
	windowMs: number = CUE_DROP_COALESCE_WINDOW_MS
): CueDropCoalescer<T> {
	const windows = new Map<string, Window<T>>();

	const close = (key: string): void => {
		const w = windows.get(key);
		if (!w) return;
		windows.delete(key);
		clearTimeout(w.timer);
		if (w.suppressed > 0) emit(w.latest, w.suppressed);
	};

	return {
		record(key, payload) {
			const open = windows.get(key);
			if (open) {
				open.suppressed++;
				open.latest = payload;
				return;
			}
			const timer = setTimeout(() => close(key), windowMs);
			timer.unref?.();
			windows.set(key, { timer, suppressed: 0, latest: payload });
			emit(payload, 1);
		},
		flush() {
			for (const key of [...windows.keys()]) close(key);
		},
		dispose() {
			for (const w of windows.values()) clearTimeout(w.timer);
			windows.clear();
		},
	};
}
