/**
 * Local Media Streaming
 *
 * Serves audio/video files to the renderer over the `maestro-media://` custom
 * protocol with HTTP range support, so `<audio>`/`<video>` can seek without
 * ever pulling the whole file into memory or across IPC.
 *
 * Access is gated two ways:
 *  - `protocol.handle` is registered on the default session only, so browser
 *    tab webviews (which run in their own `persist:browser-<id>` partitions)
 *    cannot reach the scheme at all.
 *  - Every URL carries a token minted once per boot, which keeps embedded
 *    content inside the main renderer (the sandboxed HTML preview iframe) from
 *    guessing a URL for an arbitrary file on disk.
 *
 * See src/shared/mediaTypes.ts for the URL format and supported extensions.
 */

import { randomBytes } from 'crypto';
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { Readable } from 'stream';

import {
	MEDIA_SCHEME,
	MEDIA_STREAM_HOST,
	buildMediaStreamUrl,
	getMediaMimeType,
	parseMediaStreamUrl,
} from '../../shared/mediaTypes';
import { getImageMimeType, isImageFile } from '../../shared/gitUtils';
import { hexToUtf8 } from '../../shared/previewMarker';

function getFileExtension(filePath: string): string | null {
	const lastSlash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
	const name = filePath.slice(lastSlash + 1);
	const dot = name.lastIndexOf('.');
	if (dot <= 0 || dot === name.length - 1) return null;
	return name.slice(dot + 1).toLowerCase();
}

/**
 * MIME type for a local raster image servable over `maestro-media://`, or `null`.
 *
 * Reuses the shared `isImageFile()` classification while intentionally excluding
 * `.svg`: SVGs can carry active script/markup and stay on the existing
 * data-URL/sanitized rendering path.
 */
export function getStreamableImageMimeType(filePath: string): string | null {
	const ext = getFileExtension(filePath);
	if (!ext || ext === 'svg') return null;
	if (!isImageFile(`.${ext}`)) return null;
	return getImageMimeType(ext);
}

/** Whether a local file path is a raster image servable over `maestro-media://`. */
export function isStreamableImageFile(filePath: string): boolean {
	return getStreamableImageMimeType(filePath) !== null;
}

/** MIME type for any audio, video, or raster image servable over `maestro-media://`. */
export function getStreamableMediaMimeType(filePath: string): string | null {
	return getMediaMimeType(filePath) ?? getStreamableImageMimeType(filePath);
}

/**
 * Validate a `maestro-media://` URL for audio, video, or streamable raster images
 * and recover the absolute file path.
 */
export function parseStreamableMediaUrl(url: string, expectedToken: string): string | null {
	const mediaPath = parseMediaStreamUrl(url, expectedToken);
	if (mediaPath) return mediaPath;

	if (!expectedToken) return null;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (parsed.protocol !== `${MEDIA_SCHEME}:` || parsed.host !== MEDIA_STREAM_HOST) return null;

	const segments = parsed.pathname.replace(/^\//, '').split('/');
	if (segments.length !== 2) return null;
	const [token, hex] = segments;
	if (token !== expectedToken) return null;

	const filePath = hexToUtf8(hex);
	if (!filePath || !isStreamableImageFile(filePath)) return null;
	return filePath;
}

/**
 * Per-boot capability token embedded in every media stream URL. Regenerated on
 * each launch, so URLs persisted in file tabs go stale rather than becoming a
 * durable handle to the filesystem.
 */
const MEDIA_STREAM_TOKEN = randomBytes(16).toString('hex');

/**
 * Build the renderer-facing stream URL for a local media file.
 *
 * Optional `revision` appends a cache-busting `?v=` query parameter (e.g.
 * `${Math.trunc(stat.mtimeMs)}-${stat.size}`) so rewriting a raster image on
 * disk changes `<img src>` and forces Chromium/React to reload pixels.
 */
export function buildLocalMediaStreamUrl(absolutePath: string, revision?: string): string {
	const base = buildMediaStreamUrl(MEDIA_STREAM_TOKEN, absolutePath);
	return revision ? `${base}?v=${encodeURIComponent(revision)}` : base;
}

type ParsedRange = { start: number; end: number };

/**
 * Parse a `Range: bytes=...` header against a known file size.
 *
 * @returns `null` when there is no usable range (serve the whole file),
 *   `'unsatisfiable'` when the client asked for bytes that do not exist, or the
 *   resolved inclusive byte range.
 */
export function parseRangeHeader(
	header: string | null,
	size: number
): ParsedRange | null | 'unsatisfiable' {
	if (!header) return null;
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) return null;

	const [, rawStart, rawEnd] = match;
	if (rawStart === '' && rawEnd === '') return null;

	let start: number;
	let end: number;
	if (rawStart === '') {
		// Suffix form (`bytes=-500`): the trailing N bytes.
		const suffix = Number(rawEnd);
		if (suffix <= 0) return 'unsatisfiable';
		start = Math.max(0, size - suffix);
		end = size - 1;
	} else {
		start = Number(rawStart);
		end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1);
	}

	if (start >= size || start > end) return 'unsatisfiable';
	return { start, end };
}

/** Explicit per-stream chunk size so open media/image streams bound off-heap Buffers. */
export const MEDIA_STREAM_HIGH_WATER_MARK = 64 * 1024;
/** Maximum number of concurrently open local media/image file streams. */
export const MAX_CONCURRENT_MEDIA_STREAMS = 32;

let activeMediaStreams = 0;

/**
 * Requests whose stream still holds a slot. A Request built with a caller's signal
 * follows it through a weak reference that only the Request keeps alive, so the
 * handler holds each one until its slot frees; a collected Request would leave an
 * aborted stream holding its slot forever.
 */
const streamingRequests = new Set<Request>();

/** Current count of live local media streams (for diagnostics and tests). */
export function getActiveMediaStreamCount(): number {
	return activeMediaStreams;
}

/**
 * Handle one `maestro-media://` request. Registered via `protocol.handle` in
 * src/main/index.ts.
 */
export async function handleMediaStreamRequest(request: Request): Promise<Response> {
	if (request.signal?.aborted) {
		return new Response(null, { status: 499 });
	}

	const filePath = parseStreamableMediaUrl(request.url, MEDIA_STREAM_TOKEN);
	if (!filePath) return new Response('bad request', { status: 400 });

	const mimeType = getStreamableMediaMimeType(filePath);
	if (!mimeType) return new Response('unsupported media type', { status: 415 });

	let size: number;
	try {
		const info = await stat(filePath);
		if (!info.isFile()) return new Response('not found', { status: 404 });
		size = info.size;
	} catch (err) {
		// Only swallow "file went away" - every other fs error (EACCES, EIO)
		// should surface to Sentry instead of masquerading as a 404.
		if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
			return new Response('not found', { status: 404 });
		}
		throw err;
	}

	if (request.signal?.aborted) {
		return new Response(null, { status: 499 });
	}

	const range = parseRangeHeader(request.headers.get('range'), size);
	if (range === 'unsatisfiable') {
		return new Response(null, {
			status: 416,
			headers: { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' },
		});
	}

	const start = range ? range.start : 0;
	const end = range ? range.end : Math.max(0, size - 1);
	const length = size === 0 ? 0 : end - start + 1;

	const headers: Record<string, string> = {
		'content-type': mimeType,
		'accept-ranges': 'bytes',
		'content-length': String(length),
		// The file can change on disk under an open tab; never let Chromium
		// serve a stale body for a path that was just rewritten.
		'cache-control': 'no-store',
	};
	if (range) headers['content-range'] = `bytes ${start}-${end}/${size}`;

	if (length === 0) {
		return new Response(null, { status: range ? 206 : 200, headers });
	}

	if (activeMediaStreams >= MAX_CONCURRENT_MEDIA_STREAMS) {
		return new Response('too many requests', {
			status: 429,
			headers: { 'retry-after': '1' },
		});
	}

	activeMediaStreams += 1;
	let released = false;
	const nodeStream = createReadStream(filePath, {
		start,
		end,
		highWaterMark: MEDIA_STREAM_HIGH_WATER_MARK,
	});
	const signal = request.signal;
	streamingRequests.add(request);
	const release = () => {
		if (released) return;
		released = true;
		streamingRequests.delete(request);
		activeMediaStreams = Math.max(0, activeMediaStreams - 1);
		signal?.removeEventListener('abort', onAbort);
	};
	const onAbort = () => {
		if (!nodeStream.destroyed) {
			nodeStream.destroy();
		}
		release();
	};
	nodeStream.once('close', release);
	nodeStream.once('end', release);
	if (signal) {
		if (signal.aborted) {
			onAbort();
			return new Response(null, { status: 499 });
		}
		signal.addEventListener('abort', onAbort, { once: true });
	}

	const body = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

	return new Response(body, { status: range ? 206 : 200, headers });
}
