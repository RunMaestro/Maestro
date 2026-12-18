/**
 * HTTP compression (Brotli / Gzip) for web-desktop static assets, HTML, and JSON APIs.
 *
 * - `registerAssetCompression(scope)`: streaming compression + bounded LRU cache
 *   for content-hashed static build artifacts under `/desktop/assets/`.
 * - `registerResponseCompression(scope)`: dynamic on-the-fly Brotli/Gzip compression
 *   for GET 200 responses (HTML, JSON, JS, CSS, SVG >= 1024 bytes), excluding `/auth/*`
 *   and error responses, while skipping already-compressed static assets.
 */

import type { FastifyInstance } from 'fastify';
import { PassThrough, Readable } from 'node:stream';
import {
	brotliCompressSync,
	constants as zlibConstants,
	createBrotliCompress,
	createGzip,
	gzipSync,
} from 'node:zlib';

const MIN_COMPRESS_BYTES = 1024;
const SYNC_COMPRESS_MAX_BYTES = 64 * 1024;
const MAX_UNCOMPRESSED_CACHEABLE_BYTES = 4 * 1024 * 1024;
export const MAX_CACHEABLE_ASSET_BYTES = 1 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
export const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const COMPRESSIBLE_CONTENT_TYPE =
	/^(?:text\/|application\/(?:javascript|ecmascript|json|wasm|xml)|image\/svg\+xml)/i;
const DYNAMIC_COMPRESSIBLE_CONTENT_TYPE =
	/^(?:text\/(?:html|css|javascript)|application\/(?:json|javascript|ecmascript|xml)|image\/svg\+xml)/i;
const AUTH_ROUTE_PATH = /(?:^|\/)(?:auth|login)(?:\/|$)/i;
const STATIC_ASSET_SCOPE_PATH = /(?:^|\/)desktop\/assets\//i;
const CONTENT_HASHED_ASSET = /-[A-Za-z0-9_-]{8}\.(?:js|css|svg|wasm|json)$/i;

// Shared bounded LRU cache across web-desktop and Maestro Lite static asset
// scopes so identical immutable hashed assets are compressed once per process.
const sharedCompressedCache = new Map<string, Buffer>();
let sharedCachedBytes = 0;
// Monotonic generation bumped on every clear so in-flight async compression
// streams that started before clear/stop cannot repopulate the cleared cache.
let sharedCacheGeneration = 0;

/** Drop all cached compressed static asset buffers to reclaim external memory. */
export function clearSharedCompressedCache(): void {
	sharedCacheGeneration += 1;
	sharedCompressedCache.clear();
	sharedCachedBytes = 0;
}

/** Inspect shared compressed cache utilization (used in diagnostics and unit tests). */
export function getSharedCompressedCacheStats(): {
	entries: number;
	bytes: number;
	maxBytes: number;
	maxAssetBytes: number;
} {
	return {
		entries: sharedCompressedCache.size,
		bytes: sharedCachedBytes,
		maxBytes: MAX_CACHE_BYTES,
		maxAssetBytes: MAX_CACHEABLE_ASSET_BYTES,
	};
}

function putSharedCompressedCache(key: string, buf: Buffer, expectedGeneration?: number): void {
	if (expectedGeneration !== undefined && expectedGeneration !== sharedCacheGeneration) return;
	if (buf.length > MAX_CACHEABLE_ASSET_BYTES || buf.length > MAX_CACHE_BYTES) return;
	const existing = sharedCompressedCache.get(key);
	if (existing) {
		sharedCachedBytes -= existing.length;
		sharedCompressedCache.delete(key);
	}
	while (
		sharedCompressedCache.size >= MAX_CACHE_ENTRIES ||
		(sharedCachedBytes + buf.length > MAX_CACHE_BYTES && sharedCompressedCache.size > 0)
	) {
		const oldestKey = sharedCompressedCache.keys().next().value;
		if (!oldestKey) break;
		const oldestBuf = sharedCompressedCache.get(oldestKey);
		if (oldestBuf) sharedCachedBytes -= oldestBuf.length;
		sharedCompressedCache.delete(oldestKey);
	}
	if (sharedCachedBytes + buf.length > MAX_CACHE_BYTES) return;
	sharedCompressedCache.set(key, buf);
	sharedCachedBytes += buf.length;
}

function assetPathname(url: string): string {
	const queryIdx = url.indexOf('?');
	return queryIdx >= 0 ? url.slice(0, queryIdx) : url;
}

type SupportedEncoding = 'br' | 'gzip';

/** Select the best mutually supported encoding from an Accept-Encoding header. */
export function negotiateAssetEncoding(
	acceptEncoding: string | string[] | undefined
): SupportedEncoding | null {
	if (!acceptEncoding) return null;
	const header = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : acceptEncoding;
	let brQ = 0;
	let gzipQ = 0;
	for (const part of header.split(',')) {
		const [rawName, ...params] = part.trim().split(';');
		const name = rawName.trim().toLowerCase();
		if (name !== 'br' && name !== 'gzip') continue;
		let q = 1;
		for (const param of params) {
			const [k, v] = param.trim().split('=');
			if (k?.trim().toLowerCase() === 'q' && v !== undefined) {
				const parsed = Number.parseFloat(v.trim());
				if (Number.isFinite(parsed)) q = parsed;
			}
		}
		if (q <= 0) continue;
		if (name === 'br' && q > brQ) brQ = q;
		if (name === 'gzip' && q > gzipQ) gzipQ = q;
	}
	if (brQ === 0 && gzipQ === 0) return null;
	return brQ >= gzipQ ? 'br' : 'gzip';
}

function appendVaryAcceptEncoding(existing: string | number | string[] | undefined): string {
	if (!existing) return 'Accept-Encoding';
	const list = Array.isArray(existing) ? existing.join(', ') : String(existing);
	if (
		list
			.split(',')
			.some((token) => token.trim().toLowerCase() === 'accept-encoding' || token.trim() === '*')
	) {
		return list;
	}
	return `${list}, Accept-Encoding`;
}

/**
 * Attach on-the-fly Brotli/Gzip compression to a Fastify static asset scope.
 * Must be registered in an encapsulated scope serving static build assets only.
 */
export function registerAssetCompression(scope: FastifyInstance): void {
	scope.addHook('onSend', async (request, reply, payload) => {
		// Always advertise Vary: Accept-Encoding in this static-asset scope (including 304 responses
		// where @fastify/send strips Content-Type) so shared caches never mix representations.
		reply.header('Vary', appendVaryAcceptEncoding(reply.getHeader('vary')));
		const contentType = reply.getHeader('content-type');
		if (typeof contentType !== 'string' || !COMPRESSIBLE_CONTENT_TYPE.test(contentType)) {
			return payload;
		}
		if (request.method !== 'GET' || reply.statusCode !== 200) return payload;
		if (request.headers.range || reply.getHeader('content-encoding')) return payload;
		const contentLengthHeader = reply.getHeader('content-length');
		const contentLength =
			typeof contentLengthHeader === 'number'
				? contentLengthHeader
				: typeof contentLengthHeader === 'string'
					? Number.parseInt(contentLengthHeader, 10)
					: undefined;
		if (
			contentLength !== undefined &&
			Number.isFinite(contentLength) &&
			contentLength < MIN_COMPRESS_BYTES
		) {
			return payload;
		}
		const encoding = negotiateAssetEncoding(request.headers['accept-encoding']);
		if (!encoding) return payload;

		const rawEtag = reply.getHeader('etag');
		const pathname = assetPathname(request.url);
		const cacheable =
			CONTENT_HASHED_ASSET.test(pathname) &&
			(contentLength === undefined || contentLength <= MAX_UNCOMPRESSED_CACHEABLE_BYTES);
		const cacheKey = cacheable ? `${encoding}:${String(rawEtag ?? '')}:${pathname}` : null;
		if (cacheKey) {
			const hit = sharedCompressedCache.get(cacheKey);
			if (hit) {
				// Refresh LRU order
				sharedCompressedCache.delete(cacheKey);
				sharedCompressedCache.set(cacheKey, hit);
				if (payload instanceof Readable && !payload.destroyed) {
					payload.destroy();
				}
				reply.header('Content-Encoding', encoding);
				reply.header('Content-Length', hit.length);
				if (typeof rawEtag === 'string' && !rawEtag.startsWith('W/')) {
					reply.header('ETag', `W/${rawEtag}`);
				}
				return hit;
			}
		}

		let source: Readable;
		if (payload instanceof Readable) {
			source = payload;
		} else if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
			const buf = typeof payload === 'string' ? Buffer.from(payload) : payload;
			if (buf.length < MIN_COMPRESS_BYTES) return payload;
			source = Readable.from([buf]);
		} else {
			return payload;
		}

		// Quality 4 Brotli compresses JS/CSS slightly tighter than gzip-6 while staying fast (~10ms/MB).
		const compressor =
			encoding === 'br'
				? createBrotliCompress({
						params: {
							[zlibConstants.BROTLI_PARAM_QUALITY]: 4,
							[zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
						},
					})
				: createGzip({ level: 6 });

		reply.header('Content-Encoding', encoding);
		reply.removeHeader('content-length');
		// Convert a strong ETag to a weak ETag per RFC 9110 when transforming representation coding,
		// keeping conditional If-None-Match checks compatible with @fastify/static's weak comparison.
		if (typeof rawEtag === 'string' && !rawEtag.startsWith('W/')) {
			reply.header('ETag', `W/${rawEtag}`);
		}

		source.on('error', (err) => {
			if (!reply.raw.headersSent) {
				reply.removeHeader('content-encoding');
				reply.removeHeader('etag');
			}
			if (!compressor.destroyed) compressor.destroy(err);
		});
		compressor.on('close', () => {
			if (!source.destroyed) source.destroy();
		});
		const stream = source.pipe(compressor);
		if (!cacheKey) return stream;

		// Capture cache generation before async streaming compression begins so an
		// in-flight response settling after clear/stop never repopulates the cache.
		const cacheGeneration = sharedCacheGeneration;

		// Tee compressed chunks into the LRU cache as they stream out without buffering TTFB.
		// Destroy the upstream compressor & release chunks immediately if the client aborts.
		const tee = new PassThrough();
		const chunks: Buffer[] = [];
		let total = 0;
		let aborted = false;
		tee.on('close', () => {
			if (!stream.readableEnded) {
				aborted = true;
				chunks.length = 0;
				if (!compressor.destroyed) compressor.destroy();
			}
		});
		stream.on('data', (chunk: Buffer) => {
			if (!aborted) {
				if (cacheGeneration !== sharedCacheGeneration) {
					aborted = true;
					chunks.length = 0;
					return;
				}
				total += chunk.length;
				if (total <= MAX_CACHEABLE_ASSET_BYTES && total <= MAX_CACHE_BYTES) {
					chunks.push(chunk);
				} else {
					aborted = true;
					chunks.length = 0;
				}
			}
		});
		stream.on('end', () => {
			if (!aborted && cacheGeneration === sharedCacheGeneration && chunks.length > 0) {
				const merged = Buffer.concat(chunks, total);
				chunks.length = 0;
				putSharedCompressedCache(cacheKey, merged, cacheGeneration);
			} else {
				chunks.length = 0;
			}
		});
		stream.on('error', (err) => {
			aborted = true;
			chunks.length = 0;
			if (!tee.destroyed) tee.destroy(err);
		});
		return stream.pipe(tee);
	});
}

export interface ResponseCompressionOptions {
	/** Optional predicate returning true for pathnames that must bypass compression. */
	excludePath?: (pathname: string) => boolean;
}

/**
 * Attach dynamic Brotli/Gzip compression to a Fastify scope for GET 200 HTML,
 * JSON, JS, CSS, and SVG responses >= 1024 bytes.
 *
 * Excludes `/auth/*` routes and non-200/error responses, preserves Vary on 200
 * and 304, weakifies strong ETags when encoding, and skips responses that
 * already carry `Content-Encoding` (preventing double compression of static assets).
 */
export function registerResponseCompression(
	scope: FastifyInstance,
	options?: ResponseCompressionOptions
): void {
	scope.addHook('onSend', async (request, reply, payload) => {
		if (request.method !== 'GET') return payload;
		const pathname = assetPathname(request.url);
		if (
			AUTH_ROUTE_PATH.test(pathname) ||
			STATIC_ASSET_SCOPE_PATH.test(pathname) ||
			options?.excludePath?.(pathname)
		) {
			return payload;
		}
		// Keep Vary: Accept-Encoding on conditional 304 responses so caches do not mix encodings.
		if (reply.statusCode === 304) {
			reply.header('Vary', appendVaryAcceptEncoding(reply.getHeader('vary')));
			return payload;
		}
		if (reply.statusCode !== 200) return payload;
		const contentType = reply.getHeader('content-type');
		if (typeof contentType !== 'string' || !DYNAMIC_COMPRESSIBLE_CONTENT_TYPE.test(contentType)) {
			return payload;
		}
		reply.header('Vary', appendVaryAcceptEncoding(reply.getHeader('vary')));
		if (request.headers.range || reply.getHeader('content-encoding')) return payload;

		const encoding = negotiateAssetEncoding(request.headers['accept-encoding']);
		if (!encoding) return payload;

		const rawEtag = reply.getHeader('etag');
		if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
			const buf = typeof payload === 'string' ? Buffer.from(payload) : payload;
			if (buf.length < MIN_COMPRESS_BYTES) return payload;

			if (buf.length <= SYNC_COMPRESS_MAX_BYTES) {
				const compressed =
					encoding === 'br'
						? brotliCompressSync(buf, {
								params: {
									[zlibConstants.BROTLI_PARAM_QUALITY]: 4,
									[zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
								},
							})
						: gzipSync(buf, { level: 6 });
				if (compressed.length >= buf.length) return payload;
				reply.header('Content-Encoding', encoding);
				reply.header('Content-Length', compressed.length);
				if (typeof rawEtag === 'string' && !rawEtag.startsWith('W/')) {
					reply.header('ETag', `W/${rawEtag}`);
				}
				return compressed;
			}

			const source = Readable.from([buf]);
			const compressor =
				encoding === 'br'
					? createBrotliCompress({
							params: {
								[zlibConstants.BROTLI_PARAM_QUALITY]: 4,
								[zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
							},
						})
					: createGzip({ level: 6 });
			reply.header('Content-Encoding', encoding);
			reply.removeHeader('content-length');
			if (typeof rawEtag === 'string' && !rawEtag.startsWith('W/')) {
				reply.header('ETag', `W/${rawEtag}`);
			}
			source.on('error', (err) => {
				if (!reply.raw.headersSent) {
					reply.removeHeader('content-encoding');
					reply.removeHeader('etag');
				}
				if (!compressor.destroyed) compressor.destroy(err);
			});
			compressor.on('close', () => {
				if (!source.destroyed) source.destroy();
			});
			return source.pipe(compressor);
		}

		if (payload instanceof Readable) {
			const contentLengthHeader = reply.getHeader('content-length');
			const contentLength =
				typeof contentLengthHeader === 'number'
					? contentLengthHeader
					: typeof contentLengthHeader === 'string'
						? Number.parseInt(contentLengthHeader, 10)
						: undefined;
			if (
				contentLength !== undefined &&
				Number.isFinite(contentLength) &&
				contentLength < MIN_COMPRESS_BYTES
			) {
				return payload;
			}
			const source = payload;
			const compressor =
				encoding === 'br'
					? createBrotliCompress({
							params: {
								[zlibConstants.BROTLI_PARAM_QUALITY]: 4,
								[zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
							},
						})
					: createGzip({ level: 6 });
			reply.header('Content-Encoding', encoding);
			reply.removeHeader('content-length');
			if (typeof rawEtag === 'string' && !rawEtag.startsWith('W/')) {
				reply.header('ETag', `W/${rawEtag}`);
			}
			source.on('error', (err) => {
				if (!reply.raw.headersSent) {
					reply.removeHeader('content-encoding');
					reply.removeHeader('etag');
				}
				if (!compressor.destroyed) compressor.destroy(err);
			});
			compressor.on('close', () => {
				if (!source.destroyed) source.destroy();
			});
			return source.pipe(compressor);
		}

		return payload;
	});
}
