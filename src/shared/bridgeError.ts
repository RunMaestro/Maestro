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

/** Native Electron has no bridge state. Browser work resumes after reconciliation. */
export function isBridgeTransportReady(): boolean {
	const bridgeWindow = (globalThis as unknown as { window?: Record<string, unknown> }).window;
	const state = bridgeWindow?.__MAESTRO_BRIDGE_STATE__;
	return state === undefined || state === 'connected';
}

/**
 * Resolves true once the bridge reports connected (at once when it already is,
 * or in native Electron), false when `timeoutMs` passes first.
 */
export function waitForBridgeTransportReady(timeoutMs: number): Promise<boolean> {
	if (isBridgeTransportReady()) return Promise.resolve(true);
	const target = (globalThis as unknown as { window?: EventTarget }).window;
	if (!target) return Promise.resolve(false);
	return new Promise((resolve) => {
		const finish = (ready: boolean) => {
			clearTimeout(timer);
			target.removeEventListener(WEB_BRIDGE_STATE_EVENT, onState);
			resolve(ready);
		};
		const onState = () => {
			if (isBridgeTransportReady()) finish(true);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		target.addEventListener(WEB_BRIDGE_STATE_EVENT, onState);
	});
}
