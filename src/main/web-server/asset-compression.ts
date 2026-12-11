/**
 * Streaming HTTP compression (Brotli / Gzip) for static web-desktop assets.
 *
 * Applied ONLY to static build artifacts under `/desktop/assets/` (never to
 * HTML carrying injected security tokens or authenticated JSON APIs) so there
 * is zero BREACH side-channel exposure while cutting JS/CSS transfer size by
 * ~72-75% over Tailscale, LAN, and Cloudflare tunnels with zero extra installer
 * footprint.
 */

import type { FastifyInstance } from 'fastify';
import { Readable } from 'node:stream';
import { constants as zlibConstants, createBrotliCompress, createGzip } from 'node:zlib';

const MIN_COMPRESS_BYTES = 1024;
const COMPRESSIBLE_CONTENT_TYPE =
	/^(?:text\/|application\/(?:javascript|ecmascript|json|wasm|xml)|image\/svg\+xml)/i;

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
		const etag = reply.getHeader('etag');
		if (typeof etag === 'string' && !etag.startsWith('W/')) {
			reply.header('ETag', `W/${etag}`);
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
	});
}
