/**
 * Concerto Routes for Web Server
 *
 * Serves agent-authored Concerto HTML documents (Movement panels and Cadenza
 * cards) over HTTP so the web-desktop browser bundle can render them.
 *
 * The Electron app reaches the same documents through the `maestro-concerto://`
 * protocol handler registered in `src/main/index.ts`. A browser has no such
 * handler, so without this route every HTML Movement renders as a blank iframe
 * in web-desktop (see issue #1442).
 *
 * Routes:
 * - GET /$CONCERTO_TOKEN/concerto/render?surface=&id=&revision= - one document
 *
 * The path carries a dedicated per-server token rather than the web server's
 * master security token. Documents are sandboxed, but a sandboxed frame can
 * still navigate itself, so an agent-authored mockup can exfiltrate anything in
 * its own URL. See `buildConcertoHtmlHttpPath` in shared/concerto-html.ts.
 */

import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import { FastifyInstance } from 'fastify';
import { logger } from '../../utils/logger';
import { concertoHtmlResponseHeaders, getConcertoHtmlDocumentBody } from '../../concerto-html';
import { isConcertoHtmlSurface } from '../../../shared/concerto-html';
import { negotiateAssetEncoding } from '../asset-compression';

const LOG_CONTEXT = 'WebServer:Concerto';
const MIN_COMPRESS_BYTES = 1024;
const MAX_COMPRESSED_CACHE_ENTRIES = 32;
const MAX_COMPRESSED_CACHE_BYTES = 8 * 1024 * 1024;

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

// Bounded LRU cache for compressed Concerto HTML revisions (token-free documents).
const compressedConcertoCache = new Map<string, Buffer>();
const inflightCompressedConcerto = new Map<string, Promise<Buffer>>();
let compressedConcertoCacheBytes = 0;

function putCompressedConcerto(key: string, buf: Buffer): void {
	if (buf.length > MAX_COMPRESSED_CACHE_BYTES) return;
	const existing = compressedConcertoCache.get(key);
	if (existing) {
		compressedConcertoCacheBytes -= existing.length;
		compressedConcertoCache.delete(key);
	}
	while (
		compressedConcertoCache.size >= MAX_COMPRESSED_CACHE_ENTRIES ||
		(compressedConcertoCacheBytes + buf.length > MAX_COMPRESSED_CACHE_BYTES &&
			compressedConcertoCache.size > 0)
	) {
		const oldest = compressedConcertoCache.keys().next().value;
		if (!oldest) break;
		const oldestBuf = compressedConcertoCache.get(oldest);
		if (oldestBuf) compressedConcertoCacheBytes -= oldestBuf.length;
		compressedConcertoCache.delete(oldest);
	}
	compressedConcertoCache.set(key, buf);
	compressedConcertoCacheBytes += buf.length;
}

function computeBodyEtag(body: string): string {
	const digest = createHash('sha256').update(body, 'utf8').digest('base64url').slice(0, 16);
	return `W/"${digest}"`;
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

interface RenderQuery {
	surface?: string;
	id?: string;
	/** Present so a new revision busts the frame's cache; not used for lookup. */
	revision?: string;
}

export class ConcertoRoutes {
	private concertoToken: string;

	constructor(concertoToken: string) {
		this.concertoToken = concertoToken;
	}

	registerRoutes(server: FastifyInstance): void {
		server.get(`/${this.concertoToken}/concerto/render`, async (request, reply) => {
			const { surface, id } = request.query as RenderQuery;
			if (!isConcertoHtmlSurface(surface) || !id) {
				return reply.code(400).type('text/plain').send('bad request');
			}
			const body = getConcertoHtmlDocumentBody(surface, id);
			if (body === null) {
				return reply.code(404).type('text/plain').send('not found');
			}
			const etag = computeBodyEtag(body);
			const headers: Record<string, string> = {
				...concertoHtmlResponseHeaders(surface, id),
				etag,
				vary: 'Accept-Encoding',
			};
			if (matchesIfNoneMatch(request?.headers?.['if-none-match'], etag)) {
				return reply.headers(headers).code(304).send();
			}
			// Token-free Concerto documents are safe to compress (no BREACH exposure).
			const encoding =
				Buffer.byteLength(body, 'utf8') >= MIN_COMPRESS_BYTES
					? negotiateAssetEncoding(request?.headers?.['accept-encoding'])
					: null;
			if (encoding) {
				const cacheKey = `${encoding}:${etag}`;
				let compressed = compressedConcertoCache.get(cacheKey);
				if (compressed) {
					compressedConcertoCache.delete(cacheKey);
					compressedConcertoCache.set(cacheKey, compressed);
				} else {
					let pending = inflightCompressedConcerto.get(cacheKey);
					if (!pending) {
						const rawBuf = Buffer.from(body, 'utf8');
						const work = (
							encoding === 'br'
								? brotliCompressAsync(rawBuf, {
										params: {
											[zlibConstants.BROTLI_PARAM_QUALITY]: 4,
											[zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
										},
									})
								: gzipAsync(rawBuf, { level: 6 })
						).then((buf) => {
							putCompressedConcerto(cacheKey, buf);
							return buf;
						});
						pending = work.finally(() => {
							if (inflightCompressedConcerto.get(cacheKey) === pending) {
								inflightCompressedConcerto.delete(cacheKey);
							}
						});
						inflightCompressedConcerto.set(cacheKey, pending);
					}
					compressed = await pending;
				}
				headers['content-encoding'] = encoding;
				return reply.headers(headers).send(compressed);
			}
			return reply.headers(headers).send(body);
		});

		logger.debug('Concerto routes registered', LOG_CONTEXT);
	}
}
