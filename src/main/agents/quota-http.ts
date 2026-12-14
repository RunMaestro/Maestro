/**
 * Shared HTTP client and status classification for provider quota and reset
 * endpoints (Claude reset grants, Codex reset credits, Codex usage sampler).
 */

import { fetchWithBodyTimeout } from '../utils/fetchWithTimeout';
import { captureMessage } from '../utils/sentry';

export const DEFAULT_QUOTA_HTTP_TIMEOUT_MS = 15_000;

export type QuotaHttpStatusClass = 'auth' | 'rate_limited' | 'transient' | 'unexpected';

/**
 * Classify a non-2xx HTTP status from a provider quota/reset endpoint:
 * - `auth` (401/403): account needs login; expected user-environment condition.
 * - `rate_limited` (429): upstream throttling; expected.
 * - `transient` (408 / 5xx): timeout or upstream outage; expected.
 * - `unexpected` (other 4xx): implies a malformed client request; worth Sentry warning.
 */
export function classifyQuotaHttpStatus(status: number): QuotaHttpStatusClass {
	if (status === 401 || status === 403) return 'auth';
	if (status === 429) return 'rate_limited';
	if (status === 408 || status >= 500) return 'transient';
	return 'unexpected';
}

export type QuotaEndpointResult<T> =
	| { ok: true; data: T }
	| { ok: false; kind: 'network'; error: unknown }
	| { ok: false; kind: 'http'; status: number; statusClass: QuotaHttpStatusClass }
	| { ok: false; kind: 'malformed'; error?: unknown };

export interface QuotaEndpointSentryOptions {
	httpMessage: string;
	malformedMessage?: string;
	context?: Record<string, unknown>;
	formatHttpContext?: (status: number) => Record<string, unknown>;
	formatMalformedContext?: (error: unknown) => Record<string, unknown>;
}

export interface RequestQuotaEndpointOptions {
	url: string;
	method?: 'GET' | 'POST';
	headers?: Record<string, string>;
	body?: string;
	timeoutMs?: number;
	/** When true, non-plain-object JSON values (null, arrays, primitives) fail as `malformed`. */
	requireJsonObject?: boolean;
	/** Optional Sentry warning reporting for unexpected HTTP statuses and malformed JSON. */
	sentry?: QuotaEndpointSentryOptions;
}

/**
 * Execute a JSON request against a provider quota/reset endpoint under a single
 * headers+body deadline, classifying transport errors, HTTP statuses, and JSON
 * parse failures into a discriminated result without throwing.
 */
export async function requestQuotaEndpoint<T = Record<string, unknown>>(
	opts: RequestQuotaEndpointOptions
): Promise<QuotaEndpointResult<T>> {
	const init: RequestInit = {};
	if (opts.method) init.method = opts.method;
	if (opts.headers) init.headers = opts.headers;
	if (opts.body !== undefined) init.body = opts.body;

	try {
		return await fetchWithBodyTimeout<QuotaEndpointResult<T>>(
			opts.url,
			async (response) => {
				if (!response.ok) {
					const statusClass = classifyQuotaHttpStatus(response.status);
					if (statusClass === 'unexpected' && opts.sentry) {
						const extra = opts.sentry.formatHttpContext
							? opts.sentry.formatHttpContext(response.status)
							: { ...opts.sentry.context, status: response.status };
						void captureMessage(opts.sentry.httpMessage, 'warning', extra);
					}
					return { ok: false, kind: 'http', status: response.status, statusClass };
				}

				let parsed: unknown;
				try {
					parsed = await response.json();
				} catch (error) {
					if (opts.sentry?.malformedMessage) {
						const extra = opts.sentry.formatMalformedContext
							? opts.sentry.formatMalformedContext(error)
							: { ...opts.sentry.context };
						void captureMessage(opts.sentry.malformedMessage, 'warning', extra);
					}
					return { ok: false, kind: 'malformed', error };
				}

				if (
					opts.requireJsonObject &&
					(!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
				) {
					return { ok: false, kind: 'malformed' };
				}

				return { ok: true, data: parsed as T };
			},
			init,
			opts.timeoutMs ?? DEFAULT_QUOTA_HTTP_TIMEOUT_MS
		);
	} catch (error) {
		return { ok: false, kind: 'network', error };
	}
}
