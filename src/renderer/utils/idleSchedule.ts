export type IdleHandle = { kind: 'idle' | 'timeout'; id: number };

/** requestIdleCallback where available, timeout fallback otherwise (jsdom, older WebKit). */
export function scheduleIdle(callback: () => void): IdleHandle {
	const ric = (
		window as unknown as {
			requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
		}
	).requestIdleCallback;
	if (typeof ric === 'function') {
		// The timeout bounds worst-case latency on a busy thread while still giving
		// rapid agent switches / UI interactions priority over off-screen backfill.
		return { kind: 'idle', id: ric(callback, { timeout: 800 }) };
	}
	return { kind: 'timeout', id: window.setTimeout(callback, 16) };
}

export function cancelIdle(handle: IdleHandle): void {
	if (handle.kind === 'idle') {
		const cic = (window as unknown as { cancelIdleCallback?: (id: number) => void })
			.cancelIdleCallback;
		if (typeof cic === 'function') {
			cic(handle.id);
			return;
		}
	}
	window.clearTimeout(handle.id);
}
