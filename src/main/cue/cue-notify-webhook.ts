/**
 * Forward Cue notifications to an external URL (`cue engine start
 * --notify-webhook <url>`): every `action: notify` run, and every Cue run that
 * failed on an expired agent login. A headless server has no window to toast
 * in, so this is how a person hears about either.
 *
 * Security hardening (`F-10`, `PM-08`):
 * - Blocks loopback, RFC1918, link-local, cloud metadata (`169.254.169.254`),
 *   and ULA (`fc00::/7`) targets unless explicitly waived via
 *   `cue.risk.outbound-webhook-target`.
 * - Rejects plaintext `http://` URLs with Basic auth credentials unless waived.
 * - Enforces `redirect: 'error'` (never follows 3xx redirects to internal IPs).
 * - Pins the DNS-validated IP via a custom `http.Agent` / `https.Agent` `lookup`
 *   callback so DNS rebinding between validation and TCP connect is impossible.
 *
 * No Electron imports.
 */

import * as dns from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import { fetchWithTimeout } from '../utils/fetchWithTimeout';

export const WEBHOOK_MAX_IN_FLIGHT = 4;
export const WEBHOOK_MAX_QUEUED = 100;
export const WEBHOOK_TIMEOUT_MS = 5_000;

/** Structured metadata emitted on headless fail-closed policy blocks (never prompt, payload, output, or env). */
export interface CueExternalEscalationMetadata {
	policyId: string;
	tier: 1 | 2 | 3;
	chokePoint: string;
	guardKind?: string;
	overridable: boolean;
	policyReceiptId?: string;
	cliCommand?: string;
}

/** What the standalone runner reports. Everything here ends up in the body. */
export interface CueExternalNotification {
	type: 'cue.notify' | 'agent.auth_expired' | 'cue.policy_blocked';
	agent: { id: string; name: string; toolType: string };
	subscription: string;
	pipeline: string | null;
	runId: string;
	/** `cue.notify`: the toast title (the agent's name). `agent.auth_expired`: "<agent>: login expired". `cue.policy_blocked`: "<agent>: policy blocked". */
	title: string;
	/**
	 * `cue.notify`: the toast text the notify action defines (`notify.message`,
	 * then `label`, then the notify subscription's own `prompt` field, then its
	 * name). `agent.auth_expired`: the error bank's fixed classification.
	 * `cue.policy_blocked`: policy rule violation message.
	 */
	message: string;
	sticky: boolean;
	escalation?: CueExternalEscalationMetadata;
}

export interface NotifyWebhookBody extends CueExternalNotification {
	version: 1;
	timestamp: string;
}

/** The parsed target. `display` is the only form that may be logged. */
export interface NotifyWebhookTarget {
	/** The URL POSTed to, WITHOUT user info: fetch refuses a URL carrying credentials. */
	url: string;
	display: string;
	/** `Basic ...` built from the URL's `user:pass@`, when it had one. */
	authorization?: string;
}

export interface NotifyWebhookUrlPolicyOptions {
	/** Waived via `cue.risk.outbound-webhook-target` to allow loopback/RFC1918/link-local targets. */
	allowPrivateTargets?: boolean;
	/** Waived via `cue.risk.outbound-webhook-target` to allow plaintext `http://` Basic auth. */
	allowInsecureBasicAuth?: boolean;
}

export type DnsLookupAllFn = (
	hostname: string
) => Promise<Array<{ address: string; family: number }>>;

export class CueNotifyWebhookSsrfError extends Error {
	readonly code = 'CUE_OUTBOUND_WEBHOOK_SSRF_BLOCKED';
	constructor(message: string) {
		super(message);
		this.name = 'CueNotifyWebhookSsrfError';
	}
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
	const parts = ip.split('.');
	if (parts.length !== 4) return null;
	const nums: number[] = [];
	for (const part of parts) {
		if (!/^\d+$/.test(part)) return null;
		const n = Number(part);
		if (!Number.isInteger(n) || n < 0 || n > 255) return null;
		nums.push(n);
	}
	return [nums[0], nums[1], nums[2], nums[3]];
}

function isPrivateOrReservedIpv4(octets: [number, number, number, number]): boolean {
	const [a, b] = octets;
	if (a === 0) return true; // 0.0.0.0/8 ("this" network)
	if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
	if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
	if (a === 127) return true; // 127.0.0.0/8 (loopback)
	if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local + cloud metadata 169.254.169.254)
	if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
	if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
	if (a === 192 && b === 0 && octets[2] === 0) return true; // 192.0.0.0/24
	if (a === 192 && b === 0 && octets[2] === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
	if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
	if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
	return false;
}

function extractMappedIpv4FromIpv6(normalized: string): [number, number, number, number] | null {
	// Dotted-quad form: ::ffff:127.0.0.1
	const dottedMatch = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(normalized);
	if (dottedMatch) {
		return parseIpv4Octets(dottedMatch[1]);
	}
	// Hex form produced by URL / Node normalization: ::ffff:7f00:1 or ::ffff:a9fe:a9fe
	const hexMatch = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
	if (hexMatch) {
		const hi = parseInt(hexMatch[1], 16);
		const lo = parseInt(hexMatch[2], 16);
		return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
	}
	return null;
}

/**
 * Returns true when `rawIp` is loopback, RFC1918 private, link-local / cloud
 * metadata (`169.254.0.0/16`, `fe80::/10`), ULA (`fc00::/7`), IPv4-mapped
 * private IPv6, multicast, or unspecified (`0.0.0.0`, `::`).
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
	const cleaned = rawIp
		.trim()
		.replace(/^\[|\]$/g, '')
		.split('%')[0]
		.toLowerCase();
	const family = net.isIP(cleaned);
	if (family === 4) {
		const octets = parseIpv4Octets(cleaned);
		return octets ? isPrivateOrReservedIpv4(octets) : true;
	}
	if (family === 6) {
		if (cleaned === '::' || cleaned === '::1') return true;
		const mapped = extractMappedIpv4FromIpv6(cleaned);
		if (mapped) return isPrivateOrReservedIpv4(mapped);
		// Expand leading group to check fc00::/7 (fc/fd), fe80::/10 (fe80..febf), ff00::/8.
		const firstGroup = cleaned.split(':')[0];
		if (firstGroup) {
			const hi = parseInt(firstGroup, 16);
			if (Number.isFinite(hi)) {
				if ((hi & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
				if ((hi & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
				if ((hi & 0xff00) === 0xff00) return true; // ff00::/8 multicast
			}
		}
		// Check all-zeros or ::0:0:1 forms
		const groups = cleaned.split(':').filter((g) => g.length > 0);
		if (groups.every((g) => /^0+$/.test(g))) return true;
		if (groups.length === 1 && /^0*1$/.test(groups[0]) && cleaned.startsWith('::')) return true;
		return false;
	}
	// Unknown/malformed IP literal: fail closed.
	return true;
}

function isBlockedHostnameLiteral(hostname: string): boolean {
	const lower = hostname
		.trim()
		.replace(/^\[|\]$/g, '')
		.toLowerCase();
	if (!lower) return true;
	if (lower === 'localhost' || lower.endsWith('.localhost')) return true;
	if (lower === 'metadata.google.internal' || lower === 'metadata') return true;
	if (net.isIP(lower) !== 0) {
		return isPrivateOrReservedIp(lower);
	}
	return false;
}

/**
 * Accept http(s) URLs only. Rejects plaintext `http://` Basic auth and
 * private/loopback/link-local/metadata literals unless explicitly waived via
 * `cue.risk.outbound-webhook-target`. Throws a message that never echoes the
 * query string or credentials.
 */
export function parseNotifyWebhookUrl(
	raw: string,
	options: NotifyWebhookUrlPolicyOptions = {}
): NotifyWebhookTarget {
	let parsed: URL;
	try {
		parsed = new URL(String(raw).trim());
	} catch {
		throw new Error('--notify-webhook expects an http:// or https:// URL');
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error(
			`--notify-webhook expects an http:// or https:// URL, got a ${parsed.protocol.replace(/:$/, '')} URL`
		);
	}

	const hasCredentials = Boolean(parsed.username || parsed.password);
	if (hasCredentials && parsed.protocol === 'http:' && !options.allowInsecureBasicAuth) {
		throw new CueNotifyWebhookSsrfError(
			'--notify-webhook refuses plaintext http:// URLs with Basic auth credentials (use https:// or grant a cue.risk.outbound-webhook-target waiver)'
		);
	}

	if (!options.allowPrivateTargets && isBlockedHostnameLiteral(parsed.hostname)) {
		throw new CueNotifyWebhookSsrfError(
			`--notify-webhook target host "${parsed.hostname}" resolves to a private, loopback, or link-local address (grant a cue.risk.outbound-webhook-target waiver to allow)`
		);
	}

	// fetch() rejects a URL with user info (a TypeError, every time), so
	// `https://user:pass@host/` is turned into a Basic Authorization header.
	let authorization: string | undefined;
	if (hasCredentials) {
		const user = decodeURIComponent(parsed.username);
		const pass = decodeURIComponent(parsed.password);
		authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
		parsed.username = '';
		parsed.password = '';
	}
	return {
		url: parsed.toString(),
		display: `${parsed.origin}${parsed.pathname}`,
		...(authorization ? { authorization } : {}),
	};
}

export interface PinnedWebhookResolution {
	address: string;
	family: 4 | 6;
	hostname: string;
}

const defaultDnsLookupAll: DnsLookupAllFn = async (hostname) => {
	const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
	return results.map((entry) => ({ address: entry.address, family: entry.family }));
};

/**
 * Resolve every DNS record for `rawUrl` and verify that NONE point to a
 * private/loopback/link-local/metadata IP (unless waived). Returns the exact
 * validated IP to pin onto the outbound socket (`PM-08`).
 */
export async function resolveAndValidateWebhookTarget(
	rawUrl: string,
	options: {
		allowPrivateTargets?: boolean;
		lookupImpl?: DnsLookupAllFn;
	} = {}
): Promise<PinnedWebhookResolution> {
	const parsed = new URL(rawUrl);
	const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
	const literalFamily = net.isIP(hostname);
	if (literalFamily === 4 || literalFamily === 6) {
		if (!options.allowPrivateTargets && isPrivateOrReservedIp(hostname)) {
			throw new CueNotifyWebhookSsrfError(
				`Blocked outbound webhook target IP "${hostname}" (private/loopback/link-local)`
			);
		}
		return { address: hostname, family: literalFamily, hostname };
	}

	if (!options.allowPrivateTargets && isBlockedHostnameLiteral(hostname)) {
		throw new CueNotifyWebhookSsrfError(
			`Blocked outbound webhook target host "${hostname}" (localhost/metadata)`
		);
	}

	const lookup = options.lookupImpl ?? defaultDnsLookupAll;
	const records = await lookup(hostname);
	if (!Array.isArray(records) || records.length === 0) {
		throw new Error(`DNS lookup returned no addresses for "${hostname}"`);
	}

	if (!options.allowPrivateTargets) {
		for (const record of records) {
			if (isPrivateOrReservedIp(record.address)) {
				throw new CueNotifyWebhookSsrfError(
					`Blocked outbound webhook target "${hostname}": resolved to private/reserved IP ${record.address}`
				);
			}
		}
	}

	const chosen = records[0];
	const family: 4 | 6 = chosen.family === 6 ? 6 : 4;
	return { address: chosen.address, family, hostname };
}

/**
 * Create a pinned `http.Agent` or `https.Agent` whose `lookup` ALWAYS returns
 * the pre-validated IP address, preventing DNS rebinding TOCTOU (`PM-08`).
 */
export function createPinnedWebhookAgent(
	protocol: 'http:' | 'https:',
	pinned: PinnedWebhookResolution
): http.Agent {
	const pinnedLookup: NonNullable<http.AgentOptions['lookup']> = (_hostname, options, callback) => {
		if (typeof options === 'function') {
			(options as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
				null,
				pinned.address,
				pinned.family
			);
			return;
		}
		if (options && typeof options === 'object' && options.all) {
			(
				callback as unknown as (
					err: NodeJS.ErrnoException | null,
					addresses: dns.LookupAddress[]
				) => void
			)(null, [{ address: pinned.address, family: pinned.family }]);
			return;
		}
		callback(null, pinned.address, pinned.family);
	};

	if (protocol === 'https:') {
		return new https.Agent({
			keepAlive: false,
			lookup: pinnedLookup,
			servername: pinned.hostname,
		});
	}
	return new http.Agent({
		keepAlive: false,
		lookup: pinnedLookup,
	});
}

function makeWebhookTimeoutError(totalTimeoutMs: number): Error {
	const err = new Error(`Request timed out after ${totalTimeoutMs}ms`);
	err.name = 'TimeoutError';
	return err;
}

function raceWithOverallDeadline<T>(
	work: Promise<T>,
	remainingMs: number,
	totalTimeoutMs: number
): Promise<T> {
	if (remainingMs <= 0) {
		return Promise.reject(makeWebhookTimeoutError(totalTimeoutMs));
	}
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(makeWebhookTimeoutError(totalTimeoutMs));
		}, remainingMs);
		timer.unref?.();
		work.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(err) => {
				clearTimeout(timer);
				reject(err);
			}
		);
	});
}

/**
 * Execute an outbound POST pinned to `pinned` with strict 3xx redirect refusal
 * (`redirect: 'error'`) and a single overall wall-clock deadline spanning the
 * connection, upload, headers, and response completion.
 */
async function postWithPinnedIp(
	urlStr: string,
	headers: Record<string, string>,
	bodyText: string,
	remainingTimeoutMs: number,
	pinned: PinnedWebhookResolution,
	totalTimeoutMs: number = remainingTimeoutMs
): Promise<Response> {
	if (remainingTimeoutMs <= 0) {
		throw makeWebhookTimeoutError(totalTimeoutMs);
	}
	const parsed = new URL(urlStr);
	const protocol = parsed.protocol as 'http:' | 'https:';
	const agent = createPinnedWebhookAgent(protocol, pinned);
	const transport = protocol === 'https:' ? https : http;
	const payload = Buffer.from(bodyText, 'utf8');

	return new Promise<Response>((resolve, reject) => {
		let settled = false;
		let activeResponse: http.IncomingMessage | null = null;
		let overallTimer: ReturnType<typeof setTimeout> | null = null;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			if (overallTimer) {
				clearTimeout(overallTimer);
				overallTimer = null;
			}
			agent.destroy();
			fn();
		};

		const req = transport.request(
			{
				protocol,
				hostname: parsed.hostname,
				port: parsed.port || (protocol === 'https:' ? 443 : 80),
				path: `${parsed.pathname}${parsed.search}`,
				method: 'POST',
				agent,
				timeout: remainingTimeoutMs,
				...(protocol === 'https:' ? { servername: pinned.hostname } : {}),
				headers: {
					...headers,
					Host: parsed.host,
					'Content-Length': String(payload.byteLength),
				},
			},
			(res) => {
				activeResponse = res;
				const status = res.statusCode ?? 0;
				// Strict redirect: 'error' - never follow redirects (prevents redirect-to-metadata SSRF).
				if (status >= 300 && status < 400) {
					res.resume();
					finish(() =>
						reject(
							new CueNotifyWebhookSsrfError(
								`Outbound webhook redirect (HTTP ${status}) refused (redirect: error)`
							)
						)
					);
					return;
				}
				res.resume();
				res.on('end', () => {
					finish(() => resolve(new Response(null, { status })));
				});
				res.on('error', (err) => finish(() => reject(err)));
			}
		);

		overallTimer = setTimeout(() => {
			const timeoutErr = makeWebhookTimeoutError(totalTimeoutMs);
			activeResponse?.destroy(timeoutErr);
			req.destroy(timeoutErr);
			finish(() => reject(timeoutErr));
		}, remainingTimeoutMs);
		overallTimer.unref?.();

		req.on('timeout', () => {
			const timeoutErr = makeWebhookTimeoutError(totalTimeoutMs);
			activeResponse?.destroy(timeoutErr);
			req.destroy(timeoutErr);
		});
		req.on('error', (err) => finish(() => reject(err)));
		req.end(payload);
	});
}

/** The POST body: the notification's fields, a version and a timestamp, and nothing else. */
export function buildNotifyWebhookBody(
	notification: CueExternalNotification,
	now: Date = new Date()
): NotifyWebhookBody {
	return {
		version: 1,
		type: notification.type,
		timestamp: now.toISOString(),
		agent: {
			id: notification.agent.id,
			name: notification.agent.name,
			toolType: notification.agent.toolType,
		},
		subscription: notification.subscription,
		pipeline: notification.pipeline,
		runId: notification.runId,
		title: notification.title,
		message: notification.message,
		sticky: notification.sticky,
		...(notification.escalation
			? {
					escalation: {
						policyId: notification.escalation.policyId,
						tier: notification.escalation.tier,
						chokePoint: notification.escalation.chokePoint,
						...(notification.escalation.guardKind !== undefined
							? { guardKind: notification.escalation.guardKind }
							: {}),
						overridable: notification.escalation.overridable,
						...(notification.escalation.policyReceiptId !== undefined
							? { policyReceiptId: notification.escalation.policyReceiptId }
							: {}),
						...(notification.escalation.cliCommand !== undefined
							? { cliCommand: notification.escalation.cliCommand }
							: {}),
					},
				}
			: {}),
	};
}

export interface CueNotifyWebhook {
	readonly display: string;
	/** Queue one notification. Synchronous, never throws, never waits. */
	send(notification: CueExternalNotification): void;
	/** Resolves once nothing is queued or in flight, or after `timeoutMs`. */
	flush(timeoutMs: number): Promise<void>;
}

export function createCueNotifyWebhook(options: {
	target: NotifyWebhookTarget;
	onLog: (level: string, message: string) => void;
	fetchImpl?: typeof fetchWithTimeout;
	lookupImpl?: DnsLookupAllFn;
	allowPrivateTargets?: boolean;
	timeoutMs?: number;
	now?: () => Date;
}): CueNotifyWebhook {
	const { target, onLog, fetchImpl, lookupImpl, allowPrivateTargets } = options;
	const timeoutMs = options.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
	const now = options.now ?? (() => new Date());
	const queue: NotifyWebhookBody[] = [];
	let inFlight = 0;
	let troubled = false;
	let missed = 0;
	let idleWaiters: Array<() => void> = [];

	function problem(reason: string): void {
		missed++;
		if (troubled) return;
		troubled = true;
		onLog(
			'warn',
			`Notify webhook ${target.display}: ${reason}. Further failures are counted, not logged, until a delivery succeeds.`
		);
	}

	function delivered(): void {
		if (!troubled) return;
		onLog(
			'info',
			`Notify webhook ${target.display} recovered after ${missed} failed or dropped notification(s)`
		);
		troubled = false;
		missed = 0;
	}

	function notifyIdle(): void {
		if (inFlight > 0 || queue.length > 0) return;
		const waiters = idleWaiters;
		idleWaiters = [];
		for (const resolve of waiters) resolve();
	}

	async function sendOne(body: NotifyWebhookBody): Promise<Response> {
		const deadlineAt = Date.now() + timeoutMs;
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			...(target.authorization ? { Authorization: target.authorization } : {}),
		};
		const bodyText = JSON.stringify(body);

		if (fetchImpl) {
			// When a custom fetchImpl is injected (tests), enforce literal/DNS SSRF
			// validation when lookupImpl is provided or hostname is a literal IP,
			// and ALWAYS enforce redirect: 'error' under the shared deadline.
			const parsed = new URL(target.url);
			const host = parsed.hostname.replace(/^\[|\]$/g, '');
			if (lookupImpl) {
				await raceWithOverallDeadline(
					resolveAndValidateWebhookTarget(target.url, {
						allowPrivateTargets,
						lookupImpl,
					}),
					deadlineAt - Date.now(),
					timeoutMs
				);
			} else if (!allowPrivateTargets && isBlockedHostnameLiteral(host)) {
				throw new CueNotifyWebhookSsrfError(
					`Blocked outbound webhook target host "${host}" (private/loopback/link-local)`
				);
			}
			const remainingMs = deadlineAt - Date.now();
			if (remainingMs <= 0) {
				throw makeWebhookTimeoutError(timeoutMs);
			}
			const response = await raceWithOverallDeadline(
				fetchImpl(
					target.url,
					{
						method: 'POST',
						redirect: 'error',
						headers,
						body: bodyText,
					},
					remainingMs
				),
				remainingMs,
				timeoutMs
			);
			if (response.status >= 300 && response.status < 400) {
				throw new CueNotifyWebhookSsrfError(
					`Outbound webhook redirect (HTTP ${response.status}) refused (redirect: error)`
				);
			}
			return response;
		}

		// Production path: one overall deadline spans DNS resolution + pinned HTTP POST + response end.
		const pinned = await raceWithOverallDeadline(
			resolveAndValidateWebhookTarget(target.url, {
				allowPrivateTargets,
				lookupImpl,
			}),
			deadlineAt - Date.now(),
			timeoutMs
		);
		const remainingMs = deadlineAt - Date.now();
		if (remainingMs <= 0) {
			throw makeWebhookTimeoutError(timeoutMs);
		}
		return postWithPinnedIp(target.url, headers, bodyText, remainingMs, pinned, timeoutMs);
	}

	function pump(): void {
		while (inFlight < WEBHOOK_MAX_IN_FLIGHT && queue.length > 0) {
			const body = queue.shift()!;
			inFlight++;
			let request: Promise<Response>;
			try {
				request = sendOne(body);
			} catch (err) {
				request = Promise.reject(err);
			}
			request
				.then(
					(response) => {
						if (response.ok) delivered();
						else problem(`HTTP ${response.status}`);
					},
					(err: unknown) => {
						if (err instanceof CueNotifyWebhookSsrfError) {
							problem(`blocked by SSRF guard (${err.code})`);
							return;
						}
						// Name the failure kind only: a fetch error message can quote the URL.
						const name = err instanceof Error ? err.name : 'Error';
						problem(
							name === 'TimeoutError'
								? `timed out after ${timeoutMs}ms`
								: `request failed (${name})`
						);
					}
				)
				.finally(() => {
					inFlight--;
					pump();
					notifyIdle();
				});
		}
	}

	return {
		display: target.display,
		send(notification) {
			try {
				if (queue.length >= WEBHOOK_MAX_QUEUED) {
					problem(`queue full (${WEBHOOK_MAX_QUEUED}), dropping notifications`);
					return;
				}
				queue.push(buildNotifyWebhookBody(notification, now()));
				pump();
			} catch {
				// Forwarding is best effort; it must never fail the run it reports on.
			}
		},
		flush(flushTimeoutMs) {
			if (inFlight === 0 && queue.length === 0) return Promise.resolve();
			return new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, flushTimeoutMs);
				timer.unref?.();
				idleWaiters.push(() => {
					clearTimeout(timer);
					resolve();
				});
			});
		},
	};
}
