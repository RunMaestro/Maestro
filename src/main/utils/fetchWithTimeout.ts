/**
 * Fetch With Timeout
 *
 * A bare `fetch()` has no timeout. A stalled socket hangs the caller forever,
 * which in the main process means an IPC handler that never settles and a
 * renderer spinner that never stops.
 *
 * This is the single canonical wrapper. Before it existed there were three
 * separate functions named `fetchWithTimeout` with three different signatures
 * (`leaderboard.ts`, `cue-telemetry.ts`, `bmad-manager.ts`), two more inline
 * `AbortController` + `setTimeout` blocks (`checkin.ts`, `detector.ts`,
 * `codex-usage-sampler.ts`), and a dozen call sites with no timeout at all.
 *
 * Do NOT add another copy. If a caller needs different behaviour, give it a
 * different `timeoutMs` or wrap this function locally, as `bmad-manager.ts`
 * does to attach its own Sentry reporting.
 */

/**
 * Default request budget. Deliberately generous: it is the backstop for
 * callers that have no opinion, not a target. Latency-sensitive callers pass
 * a shorter value (the models.dev catalog probe uses 3s, telemetry 10s).
 */
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

/** Compose a timeout AbortController with an optional caller signal. */
function createFetchDeadline(
	url: string,
	callerSignal: AbortSignal | null | undefined,
	timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } {
	const controller = new AbortController();
	const timeoutId = setTimeout(() => {
		controller.abort(
			new DOMException(`Request to ${url} timed out after ${timeoutMs}ms`, 'TimeoutError')
		);
	}, timeoutMs);

	// AbortSignal.any settles on whichever fires first and forwards its reason,
	// so a caller cancel stays an AbortError and a timeout stays a TimeoutError.
	const signal = callerSignal
		? AbortSignal.any([callerSignal, controller.signal])
		: controller.signal;
	return {
		signal,
		cleanup: () => clearTimeout(timeoutId),
	};
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		return Promise.reject(signal.reason);
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			}
		);
	});
}

/**
 * `fetch()` with a request budget.
 *
 * The returned promise rejects when `timeoutMs` elapses before the response
 * headers arrive. The rejection is a `TimeoutError` rather than the plain
 * `AbortError` a caller-initiated cancel produces, so the two are
 * distinguishable at the catch site.
 *
 * A `signal` passed in `options` is honoured rather than overwritten: the
 * request aborts when either that signal or the timeout fires. Clobbering it
 * would silently disable a caller's own cancellation, which is exactly the
 * kind of bug this helper exists to prevent.
 *
 * The timeout covers the response headers, not the body. A caller that reads
 * a large body with `.json()` or `.text()` can still block after this
 * resolves. Use `fetchWithBodyTimeout` when the body read must share the
 * deadline.
 *
 * @param url - The URL to request
 * @param options - Standard `RequestInit`. Any `signal` here is composed with
 *   the timeout rather than replaced.
 * @param timeoutMs - Request budget in milliseconds
 * @returns The `Response`, exactly as `fetch()` would return it. Non-2xx
 *   responses resolve normally; callers still check `response.ok`.
 */
export async function fetchWithTimeout(
	url: string,
	options: RequestInit = {},
	timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS
): Promise<Response> {
	const { signal, cleanup } = createFetchDeadline(url, options.signal, timeoutMs);
	try {
		return await fetch(url, { ...options, signal });
	} finally {
		// Release the timer as soon as the response lands. Letting it run to
		// completion would pin the closure for the full budget on every call.
		cleanup();
	}
}

/**
 * `fetch()` with a single deadline covering both the response headers and the
 * body consumption inside `consume(response)`.
 *
 * `consume(response)` is raced against the composed abort signal, so a stalled
 * or streaming body rejects with `TimeoutError` (or the caller's `AbortError`)
 * at `timeoutMs` even if the underlying `Response` implementation ignores the
 * signal. The timer and abort listener are released on every settlement path.
 *
 * @param url - The URL to request
 * @param consume - Reads and parses the `Response` within the shared budget
 * @param options - Standard `RequestInit`. Any `signal` here is composed with
 *   the timeout rather than replaced.
 * @param timeoutMs - Total budget in milliseconds for headers plus body
 * @returns Whatever `consume(response)` resolves to
 */
export async function fetchWithBodyTimeout<T>(
	url: string,
	consume: (response: Response) => Promise<T>,
	options: RequestInit = {},
	timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS
): Promise<T> {
	const { signal, cleanup } = createFetchDeadline(url, options.signal, timeoutMs);
	try {
		const response = await fetch(url, { ...options, signal });
		return await raceWithSignal(consume(response), signal);
	} finally {
		cleanup();
	}
}

/**
 * True when a rejection came from this helper's timeout rather than from a
 * caller-initiated abort or a transport failure.
 */
export function isFetchTimeoutError(error: unknown): boolean {
	return error instanceof DOMException && error.name === 'TimeoutError';
}

/** undici's words for "could not connect" and "the connection dropped while the body was read". */
const NETWORK_FAILURE_MESSAGES = new Set(['fetch failed', 'terminated']);

/**
 * True when the request got no whole answer: it timed out, `fetch()` could not connect (the machine
 * is offline, DNS failed, the connection was refused), or the connection dropped part way through
 * the body. A fact about the network, not a bug.
 */
export function isFetchUnreachableError(error: unknown): boolean {
	return (
		isFetchTimeoutError(error) ||
		(error instanceof TypeError && NETWORK_FAILURE_MESSAGES.has(error.message))
	);
}
