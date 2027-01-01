/**
 * Waits for a new quick tunnel's address to work for other devices.
 *
 * cloudflared prints the trycloudflare.com URL and connects within seconds, but
 * Cloudflare adds the DNS record later: between two and eight minutes when
 * measured on 2026-12-17. A device sent there before that gets a browser error page.
 *
 * The lookup goes to Cloudflare's DNS over HTTPS, not the system resolver: an
 * early miss is cached for a minute, and the system resolver (or the router
 * behind it) may be the one the user's own devices ask.
 */

import { fetchWithTimeout } from '../utils/fetchWithTimeout';
import { logger } from '../utils/logger';

const DNS_QUERY_URL = 'https://cloudflare-dns.com/dns-query';
const LOOKUP_TIMEOUT_MS = 5_000;
const POLL_MS = 5_000;
const MAX_WAIT_MS = 30 * 60_000;
/** Lookups in a row that may fail before we stop trusting this check. */
const MAX_FAILED_LOOKUPS = 3;

/** Whether `origin`'s host has a DNS record, or null when the lookup itself failed. */
async function hasDnsRecord(origin: string): Promise<boolean | null> {
	const name = encodeURIComponent(new URL(origin).hostname);
	try {
		const res = await fetchWithTimeout(
			`${DNS_QUERY_URL}?name=${name}&type=A`,
			{ headers: { Accept: 'application/dns-json' } },
			LOOKUP_TIMEOUT_MS
		);
		if (!res.ok) return null;
		const body = (await res.json()) as { Answer?: unknown };
		return Array.isArray(body.Answer) && body.Answer.length > 0;
	} catch {
		// Offline, or a network that blocks DNS over HTTPS: no answer either way.
		return null;
	}
}

export interface WaitForTunnelAddressOptions {
	/** Called once, when the first lookup finds no working address yet. */
	onPending: () => Promise<void> | void;
	/** Checked after every step; true ends the wait. */
	isCancelled: () => boolean;
}

/**
 * Resolve when `origin` has a DNS record. Also resolves when that cannot be
 * told (lookups blocked) or takes too long, so a broken check never keeps a
 * working tunnel from being used. The result is false in those two cases.
 */
export async function waitForTunnelAddress(
	origin: string,
	{ onPending, isCancelled }: WaitForTunnelAddressOptions
): Promise<boolean> {
	const deadline = Date.now() + MAX_WAIT_MS;
	let failedLookups = 0;
	let pending = false;
	while (!isCancelled()) {
		const found = await hasDnsRecord(origin);
		if (found || isCancelled()) return true;
		failedLookups = found === null ? failedLookups + 1 : 0;
		if (failedLookups >= MAX_FAILED_LOOKUPS || Date.now() >= deadline) {
			logger.warn('Could not confirm the new tunnel address; using it anyway', 'Live');
			return false;
		}
		if (!pending) {
			pending = true;
			await onPending();
		}
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
	}
	return true;
}
