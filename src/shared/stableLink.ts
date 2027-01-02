/**
 * Stable link: one fixed Remote Control address per Maestro install, relayed
 * through runmaestro.ai.
 *
 * A quick tunnel gets a new `*.trycloudflare.com` origin on every start. With
 * the stable link on, Maestro publishes that origin to runmaestro.ai under a
 * slug only this install can write (it holds the write key). The link the user
 * bookmarks is `https://runmaestro.ai/r/<slug>#<token>`: the page looks up the
 * current origin and forwards to `<origin>/<token>`.
 *
 * The access token rides in the URL fragment, which a browser never sends to a
 * server, so runmaestro.ai stores the tunnel origin and a hash of the write key,
 * never the token. Pure and dependency-free: main, the renderer and the CLI all
 * import it.
 */

/** The relay. Main may point it elsewhere for testing (`MAESTRO_STABLE_LINK_BASE_URL`). */
export const STABLE_LINK_BASE_URL = 'https://runmaestro.ai';

/** What this machine stores to own its slug on the relay. The key is a secret. */
export interface StableLinkConfig {
	slug: string;
	key: string;
}

/** Why the stable link cannot forward right now, or null when it can. */
export type StableLinkBlocker = 'persistent-link-off' | 'named-tunnel' | null;

/** The last attempt to tell the relay where this Maestro is. */
export interface StableLinkPublishResult {
	ok: boolean;
	/** The origin sent, or null for "offline". */
	origin: string | null;
	/** Epoch ms of the attempt. */
	at: number;
	error: string | null;
}

/** What main tells the renderer and the CLI about the stable link: no write key. */
export interface StableLinkSummary {
	/** The link to bookmark, with the access token in its fragment; null when there is no token yet. */
	url: string | null;
	slug: string;
	blocker: StableLinkBlocker;
	lastPublish: StableLinkPublishResult | null;
	/** The tunnel is up, but Cloudflare has not made its new address work yet. */
	addressPending: boolean;
}

/** What the Remote Control modal and the CLI say while `addressPending`. */
export const STABLE_LINK_ADDRESS_PENDING_TEXT =
	'Starting: Cloudflare needs a few minutes to make the new address work. The link opens Maestro as soon as it does.';

/** What the CLI and the Remote Control modal can ask for. */
export type StableLinkAction = 'on' | 'off' | 'rotate';

export function isStableLinkAction(value: unknown): value is StableLinkAction {
	return value === 'on' || value === 'off' || value === 'rotate';
}

/** One sentence on why the link cannot forward yet, for the Remote Control modal and the CLI. */
export function describeStableLinkBlocker(blocker: StableLinkBlocker): string | null {
	switch (blocker) {
		case 'persistent-link-off':
			return 'Turn on Persistent Web Link, or this link stops working at the next restart.';
		case 'named-tunnel':
			return 'Remote Control uses your own domain, which already has a fixed address. This link shows Maestro as offline.';
		default:
			return null;
	}
}

const SLUG_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[A-Za-z0-9]{24}$/;
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const RELAY_ORIGIN_PATTERN = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/;
const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function randomBytes(length: number): Uint8Array {
	const bytes = new Uint8Array(length);
	globalThis.crypto.getRandomValues(bytes);
	return bytes;
}

/** `length` characters of [A-Za-z0-9], without modulo bias. */
function randomBase62(length: number): string {
	let out = '';
	while (out.length < length) {
		for (const byte of randomBytes(length * 2)) {
			// 248 = 4 * 62: reject the top bytes so every character is equally likely.
			if (byte < 248) out += BASE62[byte % 62];
			if (out.length === length) break;
		}
	}
	return out;
}

function toBase64Url(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * A new slug: a UUID v4 plus 24 random base62 characters, about 265 random bits.
 * The slug alone grants nothing (the token is in the fragment), but it must not
 * be guessable either: it would reveal where this Maestro is reachable.
 */
export function generateStableLinkSlug(): string {
	return `${globalThis.crypto.randomUUID()}-${randomBase62(24)}`;
}

/** A new write key: 32 random bytes, base64url (43 characters). */
export function generateStableLinkKey(): string {
	return toBase64Url(randomBytes(32));
}

/** A fresh identity for this install on the relay. */
export function generateStableLinkConfig(): StableLinkConfig {
	return { slug: generateStableLinkSlug(), key: generateStableLinkKey() };
}

export function isStableLinkSlug(value: unknown): value is string {
	return typeof value === 'string' && SLUG_PATTERN.test(value);
}

/** A stored value as a config, or null when it is missing or malformed. */
export function readStableLinkConfig(value: unknown): StableLinkConfig | null {
	if (!value || typeof value !== 'object') return null;
	const { slug, key } = value as Record<string, unknown>;
	if (!isStableLinkSlug(slug) || typeof key !== 'string' || !KEY_PATTERN.test(key)) return null;
	return { slug, key };
}

/**
 * The origin the relay may forward to, from a tunnel URL: only a quick
 * tunnel's `https://<name>.trycloudflare.com`. Anything else (a named tunnel's
 * own hostname, a malformed URL) returns null; the relay refuses other origins
 * so it can never become an open redirector.
 */
export function relayOriginFromTunnelUrl(url: string | null | undefined): string | null {
	if (!url) return null;
	try {
		const origin = new URL(url).origin;
		return RELAY_ORIGIN_PATTERN.test(origin) ? origin : null;
	} catch {
		return null;
	}
}

/** The link to bookmark: the relay page for `slug`, with `token` in the fragment. */
export function stableLinkUrl(
	slug: string,
	token: string,
	baseUrl: string = STABLE_LINK_BASE_URL
): string {
	return `${baseUrl.replace(/\/+$/, '')}/r/${slug}#${token}`;
}

/** The relay API endpoint for `slug`. */
export function stableLinkApiUrl(slug: string, baseUrl: string = STABLE_LINK_BASE_URL): string {
	return `${baseUrl.replace(/\/+$/, '')}/api/relay/${slug}`;
}
