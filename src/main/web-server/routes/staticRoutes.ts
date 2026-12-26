/**
 * Static Routes for Web Server
 *
 * This module contains core route handlers extracted from web-server.ts.
 * Routes handle static files, dashboard views, PWA files, and security redirects.
 *
 * Routes:
 * - / - Redirect to GitHub (no access without token)
 * - /health - Health check endpoint
 * - /og.png - Social preview card (no token; static brand mark)
 * - /$TOKEN/manifest.json - PWA manifest
 * - /$TOKEN/sw.js - PWA service worker
 * - /$TOKEN - Web-desktop interface (the default UI)
 * - /$TOKEN/desktop - Legacy alias for the web-desktop interface
 * - /$TOKEN/acappella - A Cappella reference client (the device half of the voice protocol)
 * - /$TOKEN/session/:sessionId - Deprecated deep link, serves the desktop interface
 * - /:token - Invalid token catch-all, redirect to GitHub
 */

import { createHash, randomBytes, randomInt } from 'node:crypto';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import path from 'path';
import { existsSync, readFileSync } from 'fs';
import * as fsPromises from 'fs/promises';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { OG_IMAGE_ROUTE, buildSocialPreviewTags, resolveRequestOrigin } from '../social-preview';
import { isWebRequestAuthorized, resolveWebRequestAuth } from '../auth/web-login-policy';
import { negotiateAssetEncoding } from '../asset-compression';
import { WEB_LOGIN_PATHS } from '../../../shared/webLogin';
import { isSettingsEncoreFeatureEnabled } from '../../stores/getters';

// Logger context for all static route logs
const LOG_CONTEXT = 'WebServer:Static';

// Redirect URL for invalid/missing token requests
const REDIRECT_URL = 'https://runmaestro.ai';

/**
 * File cache for static assets that don't change at runtime.
 * Prevents blocking file reads on every request.
 */
const MIN_STATIC_COMPRESS_BYTES = 1024;
const MAX_STATIC_CACHE_ENTRIES = 16;
const MAX_STATIC_CACHE_BYTES = 2 * 1024 * 1024;

interface CachedFile {
	buf: Buffer;
	etag: string;
	br?: Buffer;
	gzip?: Buffer;
	exists: boolean;
}

const fileCache = new Map<string, CachedFile>();
let fileCacheBytes = 0;

function cachedFileSize(entry: CachedFile): number {
	return entry.buf.length + (entry.br?.length ?? 0) + (entry.gzip?.length ?? 0);
}

function evictFileCache(incomingBytes: number): void {
	while (
		fileCache.size >= MAX_STATIC_CACHE_ENTRIES ||
		(fileCacheBytes + incomingBytes > MAX_STATIC_CACHE_BYTES && fileCache.size > 0)
	) {
		const oldestKey = fileCache.keys().next().value;
		if (!oldestKey) break;
		const oldest = fileCache.get(oldestKey);
		if (oldest) fileCacheBytes -= cachedFileSize(oldest);
		fileCache.delete(oldestKey);
	}
}

function putFileCache(filePath: string, entry: CachedFile): void {
	const size = cachedFileSize(entry);
	if (size > MAX_STATIC_CACHE_BYTES) return;
	const existing = fileCache.get(filePath);
	if (existing) {
		fileCacheBytes -= cachedFileSize(existing);
		fileCache.delete(filePath);
	}
	evictFileCache(size);
	if (fileCacheBytes + size > MAX_STATIC_CACHE_BYTES) return;
	fileCache.set(filePath, entry);
	fileCacheBytes += size;
}

function touchFileCache(filePath: string, entry: CachedFile): void {
	fileCache.delete(filePath);
	fileCache.set(filePath, entry);
}

function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
	if (!header) return false;
	const raw = Array.isArray(header) ? header.join(',') : header;
	const bare = etag.startsWith('W/') ? etag.slice(2) : etag;
	for (const part of raw.split(',')) {
		const token = part.trim();
		if (token === '*' || token === etag || token === bare || token === `W/${bare}`) return true;
	}
	return false;
}

interface CachedBinaryAsset {
	data: Buffer;
	mtimeNs: bigint;
	ctimeNs: bigint;
	size: bigint;
}

interface CachedIndexTemplate {
	html: string;
	bytes: number;
	mtimeNs: bigint;
	ctimeNs: bigint;
	size: bigint;
}

const ogImageCache = new Map<string, CachedBinaryAsset>();
let ogImageCacheBytes = 0;
const indexTemplateCache = new Map<string, CachedIndexTemplate>();
let indexTemplateCacheBytes = 0;
// Monotonic generation bumped on every cache clear so in-flight async reads
// that started before clear/stop cannot repopulate cleared caches when they settle.
let staticCacheGeneration = 0;

/** Clear all in-memory static route caches (invoked on `WebServer.stop()`). */
export function clearStaticRouteCaches(): void {
	staticCacheGeneration += 1;
	fileCache.clear();
	fileCacheBytes = 0;
	ogImageCache.clear();
	ogImageCacheBytes = 0;
	indexTemplateCache.clear();
	indexTemplateCacheBytes = 0;
}

/** Inspect static route cache utilization (used in tests and diagnostics). */
export function getStaticRouteCacheStats(): {
	fileEntries: number;
	fileBytes: number;
	ogImageEntries: number;
	ogImageBytes: number;
	indexTemplateEntries: number;
	indexTemplateBytes: number;
} {
	return {
		fileEntries: fileCache.size,
		fileBytes: fileCacheBytes,
		ogImageEntries: ogImageCache.size,
		ogImageBytes: ogImageCacheBytes,
		indexTemplateEntries: indexTemplateCache.size,
		indexTemplateBytes: indexTemplateCacheBytes,
	};
}

function putOgImageCache(filePath: string, entry: CachedBinaryAsset): void {
	const size = entry.data.length;
	if (size > MAX_STATIC_CACHE_BYTES) return;
	const existing = ogImageCache.get(filePath);
	if (existing) {
		ogImageCacheBytes -= existing.data.length;
		ogImageCache.delete(filePath);
	}
	while (
		ogImageCache.size >= MAX_STATIC_CACHE_ENTRIES ||
		(ogImageCacheBytes + size > MAX_STATIC_CACHE_BYTES && ogImageCache.size > 0)
	) {
		const oldestKey = ogImageCache.keys().next().value;
		if (!oldestKey) break;
		const oldest = ogImageCache.get(oldestKey);
		if (oldest) ogImageCacheBytes -= oldest.data.length;
		ogImageCache.delete(oldestKey);
	}
	if (ogImageCacheBytes + size > MAX_STATIC_CACHE_BYTES) return;
	ogImageCache.set(filePath, entry);
	ogImageCacheBytes += size;
}

function putIndexTemplateCache(cacheKey: string, entry: CachedIndexTemplate): void {
	if (entry.bytes > MAX_STATIC_CACHE_BYTES) return;
	const existing = indexTemplateCache.get(cacheKey);
	if (existing) {
		indexTemplateCacheBytes -= existing.bytes;
		indexTemplateCache.delete(cacheKey);
	}
	while (
		indexTemplateCache.size >= MAX_STATIC_CACHE_ENTRIES ||
		(indexTemplateCacheBytes + entry.bytes > MAX_STATIC_CACHE_BYTES && indexTemplateCache.size > 0)
	) {
		const oldestKey = indexTemplateCache.keys().next().value;
		if (!oldestKey) break;
		const oldest = indexTemplateCache.get(oldestKey);
		if (oldest) indexTemplateCacheBytes -= oldest.bytes;
		indexTemplateCache.delete(oldestKey);
	}
	if (indexTemplateCacheBytes + entry.bytes > MAX_STATIC_CACHE_BYTES) return;
	indexTemplateCache.set(cacheKey, entry);
	indexTemplateCacheBytes += entry.bytes;
}

async function readMtimeCachedBuffer(filePath: string): Promise<Buffer | null> {
	const cacheGeneration = staticCacheGeneration;
	let stat: { mtimeNs: bigint; ctimeNs: bigint; size: bigint };
	try {
		stat = await fsPromises.stat(filePath, { bigint: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
			if (cacheGeneration === staticCacheGeneration) {
				const existing = ogImageCache.get(filePath);
				if (existing) {
					ogImageCacheBytes -= existing.data.length;
					ogImageCache.delete(filePath);
				}
			}
			return null;
		}
		throw err;
	}
	if (cacheGeneration === staticCacheGeneration) {
		const cached = ogImageCache.get(filePath);
		if (
			cached &&
			cached.mtimeNs === stat.mtimeNs &&
			cached.ctimeNs === stat.ctimeNs &&
			cached.size === stat.size
		) {
			ogImageCache.delete(filePath);
			ogImageCache.set(filePath, cached);
			return cached.data;
		}
	}
	const data = await fsPromises.readFile(filePath);
	if (cacheGeneration === staticCacheGeneration) {
		putOgImageCache(filePath, {
			data,
			mtimeNs: stat.mtimeNs,
			ctimeNs: stat.ctimeNs,
			size: stat.size,
		});
	}
	return data;
}

async function readMtimeCachedIndexHtml(indexPath: string, token: string): Promise<string | null> {
	const cacheGeneration = staticCacheGeneration;
	let stat: { mtimeNs: bigint; ctimeNs: bigint; size: bigint };
	const cacheKey = `${token}\0${indexPath}`;
	try {
		stat = await fsPromises.stat(indexPath, { bigint: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
			if (cacheGeneration === staticCacheGeneration) {
				const existing = indexTemplateCache.get(cacheKey);
				if (existing) {
					indexTemplateCacheBytes -= existing.bytes;
					indexTemplateCache.delete(cacheKey);
				}
			}
			return null;
		}
		throw err;
	}
	if (cacheGeneration === staticCacheGeneration) {
		const cached = indexTemplateCache.get(cacheKey);
		if (
			cached &&
			cached.mtimeNs === stat.mtimeNs &&
			cached.ctimeNs === stat.ctimeNs &&
			cached.size === stat.size
		) {
			indexTemplateCache.delete(cacheKey);
			indexTemplateCache.set(cacheKey, cached);
			return cached.html;
		}
	}
	let html = await fsPromises.readFile(indexPath, 'utf-8');
	html = html.replace(/\.\/assets\//g, `/${token}/desktop/assets/`);
	html = html.replace(/="\/assets\//g, `="/${token}/desktop/assets/`);
	if (cacheGeneration === staticCacheGeneration) {
		putIndexTemplateCache(cacheKey, {
			html,
			bytes: Buffer.byteLength(html, 'utf8'),
			mtimeNs: stat.mtimeNs,
			ctimeNs: stat.ctimeNs,
			size: stat.size,
		});
	}
	return html;
}

/**
 * Read a token-free static PWA file with caching - only reads from disk once per path.
 * Returns null if file doesn't exist.
 */
function getCachedStaticFile(filePath: string): CachedFile | null {
	const cached = fileCache.get(filePath);
	if (cached !== undefined) {
		touchFileCache(filePath, cached);
		return cached.exists ? cached : null;
	}

	// First access - read from disk and cache
	if (!existsSync(filePath)) {
		putFileCache(filePath, { buf: Buffer.alloc(0), etag: '', exists: false });
		return null;
	}

	try {
		const buf = readFileSync(filePath);
		const digest = createHash('sha256').update(buf).digest('base64url').slice(0, 16);
		const entry: CachedFile = {
			buf,
			etag: `W/"${digest}"`,
			exists: true,
		};
		putFileCache(filePath, entry);
		return entry;
	} catch {
		putFileCache(filePath, { buf: Buffer.alloc(0), etag: '', exists: false });
		return null;
	}
}

/**
 * Serve a token-free cached PWA static asset (`manifest.json`, `sw.js`) with ETag/304
 * and BREACH-safe Brotli/Gzip compression. Never used for token-injected HTML.
 */
function sendCachedPwaAsset(
	request: FastifyRequest,
	reply: FastifyReply,
	filePath: string,
	entry: CachedFile,
	contentType: string
) {
	if (typeof reply.header === 'function') {
		reply.header('Vary', 'Accept-Encoding');
		reply.header('ETag', entry.etag);
	}
	if (matchesIfNoneMatch(request?.headers?.['if-none-match'], entry.etag)) {
		return reply.code(304).send();
	}
	const encoding =
		entry.buf.length >= MIN_STATIC_COMPRESS_BYTES
			? negotiateAssetEncoding(request?.headers?.['accept-encoding'])
			: null;
	if (encoding === 'br') {
		if (!entry.br) {
			const compressed = brotliCompressSync(entry.buf, {
				params: {
					[zlibConstants.BROTLI_PARAM_QUALITY]: 4,
					[zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
				},
			});
			if (
				fileCache.get(filePath) === entry &&
				fileCacheBytes + compressed.length <= MAX_STATIC_CACHE_BYTES
			) {
				entry.br = compressed;
				fileCacheBytes += compressed.length;
			} else {
				if (typeof reply.header === 'function') {
					reply.header('Content-Encoding', 'br');
				}
				return reply.type(contentType).send(compressed);
			}
		}
		if (typeof reply.header === 'function') {
			reply.header('Content-Encoding', 'br');
		}
		return reply.type(contentType).send(entry.br);
	}
	if (encoding === 'gzip') {
		if (!entry.gzip) {
			const compressed = gzipSync(entry.buf, { level: 6 });
			if (
				fileCache.get(filePath) === entry &&
				fileCacheBytes + compressed.length <= MAX_STATIC_CACHE_BYTES
			) {
				entry.gzip = compressed;
				fileCacheBytes += compressed.length;
			} else {
				if (typeof reply.header === 'function') {
					reply.header('Content-Encoding', 'gzip');
				}
				return reply.type(contentType).send(compressed);
			}
		}
		if (typeof reply.header === 'function') {
			reply.header('Content-Encoding', 'gzip');
		}
		return reply.type(contentType).send(entry.gzip);
	}
	return reply.type(contentType).send(entry.buf.toString('utf8'));
}

/**
 * JSON for embedding inside a `<script>` element.
 *
 * `JSON.stringify` does not escape `<`, so a value containing the literal
 * `</script>` closes the element early and the rest of it lands in the
 * document as markup. A display name is typed by a person, so this is the one
 * value in the injected config that is not a token or a boolean.
 */
function jsonForScript(value: unknown): string {
	return JSON.stringify(value).replace(/</g, '\\u003c');
}

/**
 * Static Routes Class
 *
 * Encapsulates all static/core route setup logic.
 * Handles dashboard, PWA files, and security redirects.
 */
export class StaticRoutes {
	private securityToken: string;
	// Directory that ships the PWA manifest/service worker/icons. These are
	// copied into the web-desktop bundle by its vite publicDir, so this points at
	// the same bundle root as webDesktopPath.
	private webAssetsPath: string | null;
	// Web-desktop bundle root - the default browser interface, served at the
	// token root and at /<token>/desktop. Null when the bundle hasn't been built.
	private webDesktopPath: string | null;
	// Read-only token for the Concerto HTML document route, handed to the page so
	// the renderer can point a Movement's iframe at an HTTP URL the browser can
	// actually load (the desktop app uses the maestro-concerto:// scheme instead).
	private concertoToken: string;

	constructor(
		securityToken: string,
		webAssetsPath: string | null,
		webDesktopPath: string | null,
		concertoToken: string
	) {
		this.securityToken = securityToken;
		this.webAssetsPath = webAssetsPath;
		this.webDesktopPath = webDesktopPath;
		this.concertoToken = concertoToken;
	}

	/**
	 * Validate the security token from a request
	 */
	private validateToken(token: string): boolean {
		return token === this.securityToken;
	}

	/**
	 * Serve the web-desktop bundle's index.html for SPA routes.
	 *
	 * The bundle's asset references are rewritten to the absolute
	 * `/<token>/desktop/assets/` prefix (matching the asset mount in
	 * WebServer), so the same HTML renders correctly whether it is served from
	 * the token root or from `/<token>/desktop`.
	 *
	 * Takes the request, not just the reply, because the social preview tags
	 * injected below have to name an ABSOLUTE origin and only the request knows
	 * which host the page is being reached on.
	 */
	private async serveDesktopIndex(request: FastifyRequest, reply: FastifyReply): Promise<void> {
		// The Web Login gate for the HTML surface. This is a document request, so
		// it redirects to the form rather than answering 401 - a JSON error body
		// renders as a wall of text with nothing to click. `next` carries the URL
		// that was asked for so a deep link survives the detour.
		//
		// `web-login-hook.ts` deliberately leaves the index routes ungated for
		// exactly this reason; the check has to live here.
		const auth = resolveWebRequestAuth(request);
		if (!isWebRequestAuthorized(auth)) {
			const next = encodeURIComponent(request.url || `/${this.securityToken}/`);
			reply.redirect(`/${this.securityToken}/${WEB_LOGIN_PATHS.page}?next=${next}`, 302);
			return;
		}

		if (!this.webDesktopPath) {
			reply.code(503).send({
				error: 'Service Unavailable',
				message: 'Web-Desktop bundle not built. Run "npm run build:web-desktop".',
			});
			return;
		}

		const indexPath = path.join(this.webDesktopPath, 'index.html');
		try {
			const token = this.securityToken;
			// Async mtime-cached read so rebuilt asset hashes are reflected immediately without blocking I/O.
			const baseHtml = await readMtimeCachedIndexHtml(indexPath, token);
			if (baseHtml === null) {
				reply.code(404).send({
					error: 'Not Found',
					message: 'Web-Desktop bundle index.html not found.',
				});
				return;
			}

			// Inject config so the renderer's electron-shim knows where to open
			// the WebSocket bridge. The desktop app manages its own session
			// selection, so sessionId/tabId are intentionally null.
			//
			// `webLoginUser` / `webLoginRequired` say who this page was served to.
			// They are injected rather than fetched because the renderer needs the
			// answer on its first paint, and the cookie is HttpOnly so the page
			// cannot read it for itself. Keep these in step with
			// `MaestroWebClientConfig` in src/shared/webClientConfig.ts.
			const configScript = `<script>
        window.__MAESTRO_CONFIG__ = {
          securityToken: ${JSON.stringify(token)},
          hostPlatform: ${JSON.stringify(process.platform)},
          sessionId: null,
          tabId: null,
          apiBase: "/${token}/api",
          wsUrl: "/${token}/ws",
          concertoToken: ${JSON.stringify(this.concertoToken)},
          webLoginRequired: ${JSON.stringify(auth.method !== 'device-pairing' && auth.required)},
          webLoginUser: ${jsonForScript(auth.method === 'device-pairing' ? null : (auth.user ?? null))}
        };
      </script>`;

			// Wire the PWA manifest and iOS home-screen icon into the served page.
			// Both are HTTP-served under the token prefix (see registerRoutes and
			// WebServer's icons mount). The manifest uses relative start_url/scope
			// ("./"), which the browser resolves against the manifest URL, so it
			// works under the token prefix unchanged.
			const pwaLinks =
				`<link rel="manifest" href="/${token}/manifest.json" />` +
				`<link rel="icon" href="/${token}/icons/icon-192x192.png" />` +
				`<link rel="apple-touch-icon" href="/${token}/icons/icon-192x192.png" />`;

			// Open Graph / Twitter card. Built here rather than in the bundle's
			// index.html because a crawler drops a relative og:image outright, and
			// only the request knows the host the link was shared as. Absent a
			// usable Host header the block is simply omitted - a card pointing at
			// a guessed origin is worse than no card.
			const origin = resolveRequestOrigin(request.headers as Record<string, unknown> | undefined);
			const socialTags = origin ? buildSocialPreviewTags(origin) : '';

			// Random 16-32 byte hex comment masks compressed HTML length per request
			// as a BREACH mitigation for token-bearing desktop HTML (which is already
			// same-origin only with no CORS). Preserves CSP and HTML validity.
			const padLen = 16 + randomInt(17);
			const breachMask = `<!--${randomBytes(Math.ceil(padLen / 2))
				.toString('hex')
				.slice(0, padLen)}-->`;
			const html = baseHtml.replace(
				'</head>',
				`${socialTags}${configScript}${pwaLinks}${breachMask}</head>`
			);

			reply.type('text/html').send(html);
		} catch (err) {
			void captureException(err);
			logger.error('Error serving web-desktop index.html', LOG_CONTEXT, err);
			reply.code(500).send({
				error: 'Internal Server Error',
				message: 'Failed to serve web-desktop interface.',
			});
		}
	}

	/**
	 * Serve the A Cappella reference client.
	 *
	 * A second page in the same bundle, and deliberately NOT the desktop SPA: it
	 * is the device half of the voice protocol, the independent endpoint the
	 * WebRTC transport is tested against, and what a phone developer reads to see
	 * the wire behaviour. It pairs with a code like any other device, so it gets
	 * no config injection at all - handing it the token would let it skip the one
	 * flow it exists to exercise.
	 */
	private serveACappellaClient(reply: FastifyReply): void {
		// Switched off, the page does not exist: the answer is the one an unknown
		// route gets, not one that names the feature.
		if (!isSettingsEncoreFeatureEnabled('aCappella')) {
			reply.code(404).send({ error: 'Not Found' });
			return;
		}
		const indexPath = this.webDesktopPath
			? path.join(this.webDesktopPath, 'acappella-client', 'index.html')
			: null;
		if (!indexPath || !existsSync(indexPath)) {
			reply.code(503).send({
				error: 'Service Unavailable',
				message: 'A Cappella reference client not built. Run "npm run build:web-desktop".',
			});
			return;
		}

		try {
			// Read fresh so rebuilt asset hashes are reflected immediately, and point
			// both relative forms at the one asset mount: the page sits a directory
			// down from the bundle root, so Vite emits `../assets/`.
			let html = readFileSync(indexPath, 'utf-8');
			const token = this.securityToken;
			html = html.replace(/\.\.\/assets\//g, `/${token}/desktop/assets/`);
			html = html.replace(/\.\/assets\//g, `/${token}/desktop/assets/`);
			html = html.replace(/="\/assets\//g, `="/${token}/desktop/assets/`);
			reply.type('text/html').send(html);
		} catch (err) {
			void captureException(err);
			logger.error('Error serving the A Cappella reference client', LOG_CONTEXT, err);
			reply.code(500).send({
				error: 'Internal Server Error',
				message: 'Failed to serve the A Cappella reference client.',
			});
		}
	}

	/**
	 * Register all static routes on the Fastify server
	 */
	registerRoutes(server: FastifyInstance, prefixOnly = false): void {
		const token = this.securityToken;

		if (!prefixOnly) {
			// Root path - redirect to GitHub (no access without token)
			server.get('/', async (_request, reply) => {
				return reply.redirect(REDIRECT_URL, 302);
			});

			// Health check (no auth required)
			server.get('/health', async () => {
				return { status: 'ok', timestamp: Date.now() };
			});

			// Social preview card. Deliberately outside the token prefix: see
			// OG_IMAGE_ROUTE in ../social-preview.ts for why that is safe and why it
			// matters. Fastify matches a static path ahead of the `/:token` parametric
			// route below, so this cannot be swallowed by the invalid-token catch-all.
			server.get(OG_IMAGE_ROUTE, async (_request, reply) => {
				if (!this.webAssetsPath) {
					return reply.code(404).send({ error: 'Not Found' });
				}
				const imagePath = path.join(this.webAssetsPath, 'og-image.png');
				const bytes = await readMtimeCachedBuffer(imagePath);
				if (!bytes) {
					return reply.code(404).send({ error: 'Not Found' });
				}
				return reply.type('image/png').header('Cache-Control', 'public, max-age=86400').send(bytes);
			});
		}
		// PWA manifest.json (cached, token-free: safe for ETag + br/gzip)
		server.get(`/${token}/manifest.json`, async (request, reply) => {
			if (!this.webAssetsPath) {
				return reply.code(404).send({ error: 'Not Found' });
			}
			const manifestPath = path.join(this.webAssetsPath, 'manifest.json');
			const entry = getCachedStaticFile(manifestPath);
			if (entry === null) {
				return reply.code(404).send({ error: 'Not Found' });
			}
			return sendCachedPwaAsset(request, reply, manifestPath, entry, 'application/json');
		});

		// PWA service worker (cached, token-free: safe for ETag + br/gzip)
		server.get(`/${token}/sw.js`, async (request, reply) => {
			if (!this.webAssetsPath) {
				return reply.code(404).send({ error: 'Not Found' });
			}
			const swPath = path.join(this.webAssetsPath, 'sw.js');
			const entry = getCachedStaticFile(swPath);
			if (entry === null) {
				return reply.code(404).send({ error: 'Not Found' });
			}
			return sendCachedPwaAsset(request, reply, swPath, entry, 'application/javascript');
		});

		// Web-desktop interface - the default UI at the token root.
		server.get(`/${token}`, async (request, reply) => {
			await this.serveDesktopIndex(request, reply);
		});

		// Token root with trailing slash
		server.get(`/${token}/`, async (request, reply) => {
			await this.serveDesktopIndex(request, reply);
		});

		// Legacy /desktop alias - kept so URLs from before the desktop bundle
		// became the default (when it lived at /<token>/desktop) still resolve.
		server.get(`/${token}/desktop`, async (request, reply) => {
			await this.serveDesktopIndex(request, reply);
		});
		server.get(`/${token}/desktop/`, async (request, reply) => {
			await this.serveDesktopIndex(request, reply);
		});

		// The A Cappella reference client. Registered before the `/:token`
		// catch-all, which would otherwise swallow it and serve the desktop SPA.
		server.get(`/${token}/acappella`, async (_request, reply) => {
			this.serveACappellaClient(reply);
		});
		server.get(`/${token}/acappella/`, async (_request, reply) => {
			this.serveACappellaClient(reply);
		});

		// Deprecated single-session deep link. The desktop app manages its own
		// session selection, so this just serves the full interface.
		server.get(`/${token}/session/:sessionId`, async (request, reply) => {
			await this.serveDesktopIndex(request, reply);
		});

		if (prefixOnly) return;
		// Catch-all for invalid tokens - redirect to GitHub
		server.get('/:token', async (request, reply) => {
			const { token: reqToken } = request.params as { token: string };
			if (!this.validateToken(reqToken)) {
				return reply.redirect(REDIRECT_URL, 302);
			}
			// Valid token but no specific route - serve the desktop interface
			await this.serveDesktopIndex(request, reply);
		});

		logger.debug('Static routes registered', LOG_CONTEXT);
	}
}
