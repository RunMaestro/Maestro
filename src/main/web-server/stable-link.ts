/**
 * Stable link relay client: tells runmaestro.ai where this Maestro's quick
 * tunnel is, so `https://runmaestro.ai/r/<slug>#<token>` keeps working across
 * restarts. The rules (slug, key, which origins the relay accepts) live in
 * `src/shared/stableLink.ts`; the lifecycle (when to publish, on/off/rotate)
 * lives in `live-mode.ts`. This module owns the stored identity and the HTTP.
 *
 * Publishing is a single pump: the newest wanted state wins, one request at a
 * time, so a slow "online" PUT can never land after the "offline" one that
 * followed it. A transient failure retries a few times; a refusal does not.
 */

import { logger } from '../utils/logger';
import { fetchWithTimeout } from '../utils/fetchWithTimeout';
import {
	STABLE_LINK_BASE_URL,
	generateStableLinkConfig,
	readStableLinkConfig,
	stableLinkApiUrl,
	type StableLinkConfig,
	type StableLinkPublishResult,
} from '../../shared/stableLink';
import { waitForTunnelAddress } from './tunnel-address';

/** Machine-local key: the slug and write key are this install's, never synced. */
export const REMOTE_CONTROL_STABLE_LINK_KEY = 'remoteControlStableLink';

/** The store surface this module uses (`maestro-bootstrap`, or a test double). */
export interface StableLinkStore {
	get(key: 'remoteControlStableLink'): unknown;
	set(key: 'remoteControlStableLink', value: StableLinkConfig | null): void;
}

const PUBLISH_TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000];

/** The relay base URL; `MAESTRO_STABLE_LINK_BASE_URL` points it at a test deploy. */
export function stableLinkBaseUrl(): string {
	return process.env.MAESTRO_STABLE_LINK_BASE_URL?.trim() || STABLE_LINK_BASE_URL;
}

let lastPublish: StableLinkPublishResult | null = null;
let lastPublishSlug: string | null = null;
let changeListener: (() => void) | null = null;

/** Called after every publish attempt settles, so the Remote Control modal can follow it. */
export function setStableLinkChangeListener(listener: (() => void) | null): void {
	changeListener = listener;
}

/** The last publish attempt for `slug`, or null when none was made for it. */
export function getLastStableLinkPublish(slug: string): StableLinkPublishResult | null {
	return lastPublishSlug === slug ? lastPublish : null;
}

/** The saved identity on this machine, or null when the stable link is off. */
export function readStableLink(store: StableLinkStore | undefined): StableLinkConfig | null {
	if (!store) return null;
	try {
		return readStableLinkConfig(store.get(REMOTE_CONTROL_STABLE_LINK_KEY));
	} catch (err: any) {
		logger.warn(`Failed to read the stable link: ${err?.message ?? err}`, 'Live');
		return null;
	}
}

/** Mint and save a new identity. */
export function createStableLink(store: StableLinkStore): StableLinkConfig {
	const config = generateStableLinkConfig();
	store.set(REMOTE_CONTROL_STABLE_LINK_KEY, config);
	return config;
}

export function clearStableLink(store: StableLinkStore): void {
	store.set(REMOTE_CONTROL_STABLE_LINK_KEY, null);
}

// ============================================================================
// Relay HTTP
// ============================================================================

function describeRelayStatus(status: number): string {
	switch (status) {
		case 400:
			return 'runmaestro.ai refused the update (bad request).';
		case 403:
			return 'runmaestro.ai says another install owns this link. Make a new link.';
		case 404:
			return 'runmaestro.ai does not know this link. Make a new link.';
		case 429:
			return 'runmaestro.ai is rate limiting updates. Retrying.';
		default:
			return `runmaestro.ai answered ${status}.`;
	}
}

interface RelayAttempt {
	ok: boolean;
	error: string | null;
	/** A refusal that will not change on retry (4xx other than 429). */
	permanent: boolean;
}

async function relayRequest(
	config: StableLinkConfig,
	method: 'PUT' | 'DELETE',
	body: Record<string, unknown>
): Promise<RelayAttempt & { status: number | null }> {
	try {
		const response = await fetchWithTimeout(
			stableLinkApiUrl(config.slug, stableLinkBaseUrl()),
			{
				method,
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ key: config.key, ...body }),
			},
			PUBLISH_TIMEOUT_MS
		);
		if (response.ok) return { ok: true, error: null, permanent: false, status: response.status };
		const permanent = response.status >= 400 && response.status < 500 && response.status !== 429;
		return {
			ok: false,
			error: describeRelayStatus(response.status),
			permanent,
			status: response.status,
		};
	} catch (err: any) {
		return {
			ok: false,
			error: `Could not reach runmaestro.ai: ${err?.message ?? String(err)}`,
			permanent: false,
			status: null,
		};
	}
}

/**
 * Remove `config` from the relay, so its link stops forwarding. A link the
 * relay no longer knows (404) counts as removed.
 */
export async function deleteStableLinkFromRelay(
	config: StableLinkConfig
): Promise<{ ok: boolean; error: string | null }> {
	const result = await relayRequest(config, 'DELETE', {});
	if (result.ok || result.status === 404) return { ok: true, error: null };
	return { ok: false, error: result.error };
}

// ============================================================================
// Publish pump
// ============================================================================

let wanted: { config: StableLinkConfig; origin: string | null } | null = null;
let wantedVersion = 0;
let pumping: Promise<void> | null = null;
/** The `wantedVersion` whose tunnel address is not in DNS yet, or null. */
let pendingAddressVersion: number | null = null;

/** Whether the newest state is held back until its tunnel address works. */
export function isStableLinkAddressPending(): boolean {
	return wanted !== null && pendingAddressVersion === wantedVersion;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function recordPublish(
	config: StableLinkConfig,
	origin: string | null,
	result: { ok: boolean; error: string | null }
): void {
	lastPublish = { ok: result.ok, origin, at: Date.now(), error: result.error };
	lastPublishSlug = config.slug;
	if (!result.ok) {
		logger.warn(`Stable link update failed: ${result.error}`, 'Live');
	}
}

/**
 * The new tunnel has no working address yet. Make sure the relay shows
 * "offline" meanwhile: after a reconnect or a crash it still has the last,
 * dead origin, and its page would forward there.
 */
async function holdRelayOffline(config: StableLinkConfig, version: number): Promise<void> {
	pendingAddressVersion = version;
	changeListener?.();
	const last = getLastStableLinkPublish(config.slug);
	if (last?.ok && last.origin === null) return;
	const result = await relayRequest(config, 'PUT', { origin: null });
	if (version !== wantedVersion) return;
	recordPublish(config, null, result);
	changeListener?.();
}

async function pump(): Promise<void> {
	let attempt = 0;
	let reachableOrigin: string | null = null;
	while (wanted) {
		const version = wantedVersion;
		const { config, origin } = wanted;
		if (origin && origin !== reachableOrigin) {
			await waitForTunnelAddress(origin, {
				onPending: () => holdRelayOffline(config, version),
				isCancelled: () => version !== wantedVersion,
			});
			if (version !== wantedVersion) {
				attempt = 0;
				continue;
			}
			pendingAddressVersion = null;
			reachableOrigin = origin;
		}
		const result = await relayRequest(config, 'PUT', { origin });
		// A newer state arrived while this one was in flight: send that instead.
		if (version !== wantedVersion) {
			attempt = 0;
			continue;
		}
		recordPublish(config, origin, result);
		changeListener?.();
		if (result.ok || result.permanent || attempt >= RETRY_DELAYS_MS.length) {
			wanted = null;
			return;
		}
		await delay(RETRY_DELAYS_MS[attempt++]);
	}
}

/**
 * Tell the relay this Maestro is at `origin` (a quick tunnel origin), or
 * offline (null). Does nothing while the stable link is off, or when the relay
 * already has exactly this state. A new origin is held back until its address
 * works (`waitForTunnelAddress`). Resolves once the pump settles.
 */
export function publishStableLink(
	store: StableLinkStore | undefined,
	origin: string | null
): Promise<void> {
	const config = readStableLink(store);
	if (!config) return pumping ?? Promise.resolve();
	const alreadyThere =
		!pumping &&
		lastPublishSlug === config.slug &&
		lastPublish?.ok === true &&
		lastPublish.origin === origin;
	if (alreadyThere) return Promise.resolve();
	wanted = { config, origin };
	wantedVersion++;
	if (!pumping) {
		pumping = pump().finally(() => {
			pumping = null;
		});
	}
	return pumping;
}

/** Drop any pending publish (the link was turned off or replaced). */
export function cancelStableLinkPublish(): void {
	wanted = null;
	wantedVersion++;
}

export function resetStableLinkForTests(): void {
	cancelStableLinkPublish();
	pumping = null;
	pendingAddressVersion = null;
	lastPublish = null;
	lastPublishSlug = null;
	changeListener = null;
}
