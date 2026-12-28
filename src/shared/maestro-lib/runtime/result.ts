/**
 * Shared `ClientResult` constructors for runtime modules.
 */

import type { ClientError, ClientErrorCode, ClientMethod, ClientResult } from '../client/types';

export function ok<T>(value: T): ClientResult<T> {
	return { ok: true, value };
}

export function fail<T = never>(
	method: ClientMethod,
	code: ClientErrorCode,
	message: string
): ClientResult<T> {
	const error: ClientError = { code, message, method };
	return { ok: false, error };
}
