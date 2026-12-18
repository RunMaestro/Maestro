import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { describe, it, expect } from 'vitest';
import {
	buildLocalMediaStreamUrl,
	getActiveMediaStreamCount,
	getStreamableImageMimeType,
	handleMediaStreamRequest,
	isStreamableImageFile,
	MAX_CONCURRENT_MEDIA_STREAMS,
	MEDIA_STREAM_HIGH_WATER_MARK,
	parseRangeHeader,
} from '../../../main/media/media-stream';

const SIZE = 1000;

describe('parseRangeHeader', () => {
	it('returns null when there is no range header', () => {
		expect(parseRangeHeader(null, SIZE)).toBeNull();
		expect(parseRangeHeader('', SIZE)).toBeNull();
	});

	it('parses the open-ended request Chromium opens media with', () => {
		expect(parseRangeHeader('bytes=0-', SIZE)).toEqual({ start: 0, end: 999 });
	});

	it('parses a bounded range', () => {
		expect(parseRangeHeader('bytes=100-199', SIZE)).toEqual({ start: 100, end: 199 });
	});

	it('parses a single-byte range', () => {
		expect(parseRangeHeader('bytes=5-5', SIZE)).toEqual({ start: 5, end: 5 });
	});

	it('clamps an end past EOF instead of over-reading', () => {
		expect(parseRangeHeader('bytes=900-99999', SIZE)).toEqual({ start: 900, end: 999 });
	});

	it('parses a suffix range as the trailing N bytes', () => {
		expect(parseRangeHeader('bytes=-100', SIZE)).toEqual({ start: 900, end: 999 });
	});

	it('clamps a suffix range longer than the file', () => {
		expect(parseRangeHeader('bytes=-99999', SIZE)).toEqual({ start: 0, end: 999 });
	});

	it('tolerates surrounding whitespace', () => {
		expect(parseRangeHeader('  bytes=0-9  ', SIZE)).toEqual({ start: 0, end: 9 });
	});

	it('reports ranges that start past EOF as unsatisfiable', () => {
		expect(parseRangeHeader('bytes=1000-', SIZE)).toBe('unsatisfiable');
		expect(parseRangeHeader('bytes=5000-6000', SIZE)).toBe('unsatisfiable');
	});

	it('reports an inverted range as unsatisfiable', () => {
		expect(parseRangeHeader('bytes=500-100', SIZE)).toBe('unsatisfiable');
	});

	it('reports a zero-length suffix as unsatisfiable', () => {
		expect(parseRangeHeader('bytes=-0', SIZE)).toBe('unsatisfiable');
	});

	it('treats any range against an empty file as unsatisfiable', () => {
		expect(parseRangeHeader('bytes=0-', 0)).toBe('unsatisfiable');
	});

	it('ignores unsupported range syntax rather than guessing', () => {
		// Multi-range and non-byte units fall back to serving the whole file.
		expect(parseRangeHeader('bytes=0-99,200-299', SIZE)).toBeNull();
		expect(parseRangeHeader('items=0-99', SIZE)).toBeNull();
		expect(parseRangeHeader('bytes=-', SIZE)).toBeNull();
		expect(parseRangeHeader('garbage', SIZE)).toBeNull();
	});
});

describe('raster image streaming on maestro-media://', () => {
	it('allows raster image extensions and explicitly rejects .svg for XSS safety', () => {
		expect(getStreamableImageMimeType('/tmp/photo.png')).toBe('image/png');
		expect(getStreamableImageMimeType('/tmp/photo.jpg')).toBe('image/jpeg');
		expect(getStreamableImageMimeType('/tmp/photo.jpeg')).toBe('image/jpeg');
		expect(getStreamableImageMimeType('/tmp/anim.gif')).toBe('image/gif');
		expect(getStreamableImageMimeType('/tmp/pic.webp')).toBe('image/webp');
		expect(getStreamableImageMimeType('/tmp/pic.avif')).toBe('image/avif');
		expect(getStreamableImageMimeType('/tmp/pic.bmp')).toBe('image/bmp');
		expect(getStreamableImageMimeType('/tmp/favicon.ico')).toBe('image/x-icon');
		expect(isStreamableImageFile('/tmp/vector.svg')).toBe(false);
		expect(isStreamableImageFile('/tmp/notes.txt')).toBe(false);
	});

	it('serves local raster images with Cache-Control: no-store and blocks .svg with 400', async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-img-stream-'));
		try {
			const pngPath = path.join(dir, 'sample.png');
			const svgPath = path.join(dir, 'vector.svg');
			const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
			await fs.writeFile(pngPath, bytes);
			await fs.writeFile(svgPath, '<svg></svg>');

			const pngResp = await handleMediaStreamRequest(
				new Request(buildLocalMediaStreamUrl(pngPath))
			);
			expect(pngResp.status).toBe(200);
			expect(pngResp.headers.get('content-type')).toBe('image/png');
			expect(pngResp.headers.get('cache-control')).toBe('no-store');
			const body = Buffer.from(await pngResp.arrayBuffer());
			expect(body).toEqual(bytes);

			const svgResp = await handleMediaStreamRequest(
				new Request(buildLocalMediaStreamUrl(svgPath))
			);
			expect(svgResp.status).toBe(400);

			// Revision query params change the URL for cache-busting reloads while
			// still resolving cleanly via pathname in the protocol handler.
			const versionedUrl = buildLocalMediaStreamUrl(pngPath, '1700000000000-8');
			expect(versionedUrl).toContain('?v=1700000000000-8');
			const versionedResp = await handleMediaStreamRequest(new Request(versionedUrl));
			expect(versionedResp.status).toBe(200);
			expect(Buffer.from(await versionedResp.arrayBuffer())).toEqual(bytes);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it('destroys underlying read stream on request abort and bounds concurrent active streams', async () => {
		expect(MEDIA_STREAM_HIGH_WATER_MARK).toBe(64 * 1024);
		expect(MAX_CONCURRENT_MEDIA_STREAMS).toBe(32);

		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-media-abort-'));
		const openResponses: Response[] = [];
		const controllers: AbortController[] = [];
		try {
			const pngPath = path.join(dir, 'large.png');
			await fs.writeFile(pngPath, Buffer.alloc(256 * 1024, 0x42));
			const url = buildLocalMediaStreamUrl(pngPath);

			// Pre-aborted request returns 499 immediately without opening a stream.
			const preAborted = new AbortController();
			preAborted.abort();
			const preResp = await handleMediaStreamRequest(
				new Request(url, { signal: preAborted.signal })
			);
			expect(preResp.status).toBe(499);
			expect(getActiveMediaStreamCount()).toBe(0);

			// Aborting an active request destroys the stream and frees the slot.
			const abortCtrl = new AbortController();
			const abortResp = await handleMediaStreamRequest(
				new Request(url, { signal: abortCtrl.signal })
			);
			expect(abortResp.status).toBe(200);
			expect(getActiveMediaStreamCount()).toBe(1);
			abortCtrl.abort();
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(getActiveMediaStreamCount()).toBe(0);

			// Opening MAX_CONCURRENT_MEDIA_STREAMS leaves the 33rd request rejected with 429.
			for (let i = 0; i < MAX_CONCURRENT_MEDIA_STREAMS; i++) {
				const ctrl = new AbortController();
				controllers.push(ctrl);
				const resp = await handleMediaStreamRequest(new Request(url, { signal: ctrl.signal }));
				expect(resp.status).toBe(200);
				openResponses.push(resp);
			}
			expect(getActiveMediaStreamCount()).toBe(MAX_CONCURRENT_MEDIA_STREAMS);

			const excessResp = await handleMediaStreamRequest(new Request(url));
			expect(excessResp.status).toBe(429);
			expect(excessResp.headers.get('retry-after')).toBe('1');

			// Aborting all open streams frees every slot so subsequent requests succeed.
			for (const ctrl of controllers) ctrl.abort();
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(getActiveMediaStreamCount()).toBe(0);

			const afterResp = await handleMediaStreamRequest(new Request(url));
			expect(afterResp.status).toBe(200);
			await afterResp.arrayBuffer();
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(getActiveMediaStreamCount()).toBe(0);
		} finally {
			for (const ctrl of controllers) {
				if (!ctrl.signal.aborted) ctrl.abort();
			}
			for (const resp of openResponses) {
				try {
					await resp.body?.cancel();
				} catch {
					// Already cancelled/aborted
				}
			}
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
