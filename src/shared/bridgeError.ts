/** Expected bridge outages are control flow, not application failures. */
export type BridgeErrorCode =
	| 'BRIDGE_RECONNECTING'
	| 'BRIDGE_RESTORING'
	| 'BRIDGE_DISCONNECTED'
	| 'BRIDGE_TIMEOUT'
	| 'BRIDGE_RECOVERY_PENDING'
	| 'BRIDGE_SUBMISSION_UNCERTAIN';

export type BridgeSubmissionState = 'not-sent' | 'read-only' | 'unknown';

/** Carries transport state and whether a failed request could have reached the host. */
export class BridgeTransportError extends Error {
	readonly name = 'BridgeTransportError';
	constructor(
		message: string,
		readonly code: BridgeErrorCode,
		readonly submission: BridgeSubmissionState = 'not-sent',
		readonly channel?: string
	) {
		super(message);
	}
}

/** Recognize typed transport failures, including serialized errors from another realm. */
export function isBridgeTransportError(error: unknown): error is BridgeTransportError {
	return (
		error instanceof BridgeTransportError ||
		(!!error &&
			typeof error === 'object' &&
			'name' in error &&
			error.name === 'BridgeTransportError' &&
			'code' in error &&
			typeof error.code === 'string' &&
			/^BRIDGE_(?:RECONNECTING|RESTORING|DISCONNECTED|TIMEOUT|RECOVERY_PENDING|SUBMISSION_UNCERTAIN)$/.test(
				error.code
			) &&
			'submission' in error &&
			(error.submission === 'not-sent' ||
				error.submission === 'read-only' ||
				error.submission === 'unknown'))
	);
}

/**
 * A request the host provably never received: the bridge refused it locally
 * (reconnecting, restoring host state, never connected). Sending it again once
 * the bridge is back cannot run it twice. A submission that went out and lost
 * its answer is `unknown`, never this: the host may have run it.
 */
export function isBridgeNotSentError(error: unknown): error is BridgeTransportError {
	return isBridgeTransportError(error) && error.submission === 'not-sent';
}

/** Do not suppress uncertain mutations: callers must reconcile before retrying. */
export function isExpectedBridgeError(error: unknown): boolean {
	if (isBridgeTransportError(error))
		return error.submission !== 'unknown' && error.code !== 'BRIDGE_SUBMISSION_UNCERTAIN';
	// Older host/client bundles can still produce plain Errors during an upgrade.
	const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
	return (
		/^Not submitted: (?:reconnecting to the host|restoring authoritative host state)\./.test(
			message
		) ||
		/^bridge disconnected: (?:host connection is unavailable|request was not submitted|connection lost before response to )/.test(
			message
		) ||
		/^Bridge connection timed out; request was not submitted$/.test(message) ||
		/^Bridge request timed out: [^:]+:(?:get|list|read|has|is|detect|discover|search|check|count|inspect|query)(?:$|[A-Z:-])/.test(
			message
		)
	);
}

/**
 * The error text the bridge answers an unregistered or denied channel with.
 * The host never ran the request, so there is no submission to be uncertain about.
 */
export function isUnsupportedInvokeError(text: string): boolean {
	return (
		text.includes('No ipcMain handler registered') ||
		text.includes('is not available over the web interface')
	);
}

export const WEB_BRIDGE_STATE_EVENT = 'maestro:bridge-state';

function getBridgeTransportState(): string | undefined {
	const bridgeWindow = (globalThis as unknown as { window?: Record<string, unknown> }).window;
	const state = bridgeWindow?.__MAESTRO_BRIDGE_STATE__;
	return typeof state === 'string' ? state : undefined;
}

/** Native Electron has no bridge state. Browser work resumes after reconciliation. */
export function isBridgeTransportReady(): boolean {
	const state = getBridgeTransportState();
	return state === undefined || state === 'connected';
}

/**
 * Resolves true once the bridge reports connected (at once when it already is,
 * or in native Electron), false when `timeoutMs` passes first, the transport
 * enters a terminal `disconnected` state, or `signal` aborts.
 */
export function waitForBridgeTransportReady(
	timeoutMs: number,
	signal?: AbortSignal
): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	const initialState = getBridgeTransportState();
	if (initialState === undefined || initialState === 'connected') return Promise.resolve(true);
	if (initialState === 'disconnected') return Promise.resolve(false);
	const target = (globalThis as unknown as { window?: EventTarget }).window;
	if (!target) return Promise.resolve(false);
	return new Promise((resolve) => {
		let settled = false;
		const finish = (ready: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			target.removeEventListener(WEB_BRIDGE_STATE_EVENT, onState);
			signal?.removeEventListener('abort', onAbort);
			resolve(ready);
		};
		const onState = () => {
			const state = getBridgeTransportState();
			if (state === undefined || state === 'connected') finish(true);
			else if (state === 'disconnected') finish(false);
		};
		const onAbort = () => finish(false);
		const timer = setTimeout(() => finish(false), timeoutMs);
		target.addEventListener(WEB_BRIDGE_STATE_EVENT, onState);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

/**
 * True when an error represents a transient transport interruption on a safe
 * read-only or unsent request that can be transparently retried once the
 * WebSocket reconnects (never true for host business errors or uncertain writes).
 */
export function isBridgeRecoverableReadError(error: unknown): boolean {
	if (!isExpectedBridgeError(error)) return false;
	if (isBridgeTransportError(error)) {
		if (error.code === 'BRIDGE_TIMEOUT') return error.submission === 'not-sent';
		return true;
	}
	const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
	return (
		/^Not submitted: (?:reconnecting to the host|restoring authoritative host state)\./.test(
			message
		) ||
		/^bridge disconnected: (?:host connection is unavailable|request was not submitted|connection lost before response to )/.test(
			message
		) ||
		/^Bridge connection timed out; request was not submitted$/.test(message)
	);
}

export interface BridgeReadRecoveryOptions {
	/** Max milliseconds to wait for the bridge to reconnect per attempt (default 15s). */
	waitTimeoutMs?: number;
	/** Max automatic retry attempts after transient disconnects (default 2). */
	maxRetries?: number;
	/** Optional AbortSignal to cancel waiting when a modal unmounts or navigates. */
	signal?: AbortSignal;
	/** Optional hook called right before waiting for reconnect so UI can show a calm status. */
	onReconnecting?: (error: unknown) => void;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		let settled = false;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			resolve(ok);
		};
		const onAbort = () => finish(false);
		const timer = setTimeout(() => finish(true), ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

/**
 * Runs a side-effect-free read operation and transparently retries it if the
 * mobile/web WebSocket briefly drops mid-flight or while waking from sleep.
 */
export async function withBridgeReadRecovery<T>(
	operation: () => Promise<T>,
	options: BridgeReadRecoveryOptions = {}
): Promise<T> {
	const waitTimeoutMs = options.waitTimeoutMs ?? 15_000;
	const maxRetries = options.maxRetries ?? 2;
	const { signal, onReconnecting } = options;

	for (let attempt = 0; ; attempt++) {
		try {
			return await operation();
		} catch (error) {
			if (
				attempt >= maxRetries ||
				signal?.aborted ||
				!isBridgeRecoverableReadError(error) ||
				getBridgeTransportState() === 'disconnected'
			) {
				throw error;
			}
			onReconnecting?.(error);
			const ready = isBridgeTransportReady()
				? await abortableDelay(200, signal)
				: await waitForBridgeTransportReady(waitTimeoutMs, signal);
			if (!ready || signal?.aborted) {
				throw error;
			}
		}
	}
}

/**
 * Converts low-level bridge transport errors into calm, user-facing text while
 * leaving real host/application errors intact.
 */
export function formatUserFacingBridgeError(error: unknown, fallback: string): string {
	if (isBridgeRecoverableReadError(error)) {
		return 'Connection to the Maestro host was interrupted. Waiting to reconnect...';
	}
	if (isBridgeTransportError(error) && error.code === 'BRIDGE_TIMEOUT') {
		return 'The Maestro host took too long to respond. Please try again.';
	}
	return error instanceof Error && error.message ? error.message : fallback;
}
