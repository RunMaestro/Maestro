import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import {
	clearSharedCompressedCache,
	getSharedCompressedCacheStats,
	MAX_CACHE_BYTES,
	MAX_CACHEABLE_ASSET_BYTES,
	negotiateAssetEncoding,
	registerAssetCompression,
	registerResponseCompression,
} from '../../../main/web-server/asset-compression';

describe('negotiateAssetEncoding', () => {
	it('prefers brotli over gzip when both are accepted at equal quality', () => {
		expect(negotiateAssetEncoding('gzip, deflate, br')).toBe('br');
		expect(negotiateAssetEncoding('gzip;q=0.9, br;q=1.0')).toBe('br');
		expect(negotiateAssetEncoding('gzip;q=1.0, br;q=0.5')).toBe('gzip');
		expect(negotiateAssetEncoding('br;q=0, gzip')).toBe('gzip');
		expect(negotiateAssetEncoding('br;q=0, gzip;q=0')).toBeNull();
		expect(negotiateAssetEncoding(undefined)).toBeNull();
	});
});

describe('registerAssetCompression', () => {
	const largeJs = `export const payload = ${JSON.stringify('maestro-lite-perf-'.repeat(400))};\n`;

	async function createServer() {
		const app = Fastify({ logger: false });
		await app.register(async (scope) => {
			registerAssetCompression(scope);
			scope.get('/assets/main-AbCd1234.js', async (_req, reply) => {
				reply.header('Content-Type', 'application/javascript; charset=utf-8');
				reply.header('ETag', '"abc123"');
				return largeJs;
			});
			scope.get('/assets/tiny-AbCd1234.js', async (_req, reply) => {
				reply.header('Content-Type', 'application/javascript; charset=utf-8');
				return 'export const x = 1;';
			});
			scope.get('/assets/logo-AbCd1234.png', async (_req, reply) => {
				reply.header('Content-Type', 'image/png');
				return Buffer.alloc(4096, 0x89);
			});
		});
		return app;
	}

	it('compresses large JS responses with brotli and weak ETag + Vary header', async () => {
		const app = await createServer();
		try {
			const res = await app.inject({
				url: '/assets/main-AbCd1234.js',
				headers: { 'accept-encoding': 'gzip, deflate, br' },
			});
			expect(res.statusCode).toBe(200);
			expect(res.headers['content-encoding']).toBe('br');
			expect(res.headers['vary']).toContain('Accept-Encoding');
			expect(res.headers['etag']).toBe('W/"abc123"');
			expect(res.rawPayload.length).toBeLessThan(Buffer.byteLength(largeJs) / 4);
			expect(brotliDecompressSync(res.rawPayload).toString('utf8')).toBe(largeJs);
		} finally {
			await app.close();
		}
	});

	it('falls back to gzip when brotli is not accepted', async () => {
		const app = await createServer();
		try {
			const res = await app.inject({
				url: '/assets/main-AbCd1234.js',
				headers: { 'accept-encoding': 'gzip' },
			});
			expect(res.statusCode).toBe(200);
			expect(res.headers['content-encoding']).toBe('gzip');
			expect(gunzipSync(res.rawPayload).toString('utf8')).toBe(largeJs);
		} finally {
			await app.close();
		}
	});

	it('skips compression for tiny files, binary images, and range requests', async () => {
		const app = await createServer();
		try {
			const tiny = await app.inject({
				url: '/assets/tiny-AbCd1234.js',
				headers: { 'accept-encoding': 'br, gzip' },
			});
			expect(tiny.headers['content-encoding']).toBeUndefined();

			const png = await app.inject({
				url: '/assets/logo-AbCd1234.png',
				headers: { 'accept-encoding': 'br, gzip' },
			});
			expect(png.headers['content-encoding']).toBeUndefined();

			const ranged = await app.inject({
				url: '/assets/main-AbCd1234.js',
				headers: { 'accept-encoding': 'br, gzip', range: 'bytes=0-100' },
			});
			expect(ranged.headers['content-encoding']).toBeUndefined();
			expect(ranged.headers['vary']).toContain('Accept-Encoding');
		} finally {
			await app.close();
		}
	});

	it('streams real @fastify/static files with br/gzip, Vary on identity/HEAD/304, and weak ETag 304', async () => {
		const dir = mkdtempSync(path.join(tmpdir(), 'maestro-compress-'));
		writeFileSync(path.join(dir, 'bundle-AbCd1234.js'), largeJs, 'utf8');
		const app = Fastify({ logger: false });
		await app.register(async (scope) => {
			registerAssetCompression(scope);
			await scope.register(fastifyStatic, {
				root: dir,
				prefix: '/assets/',
				decorateReply: false,
			});
		});
		try {
			const br = await app.inject({
				url: '/assets/bundle-AbCd1234.js',
				headers: { 'accept-encoding': 'br, gzip' },
			});
			expect(br.statusCode).toBe(200);
			expect(br.headers['content-encoding']).toBe('br');
			expect(br.headers['vary']).toContain('Accept-Encoding');
			expect(brotliDecompressSync(br.rawPayload).toString('utf8')).toBe(largeJs);

			// Identity and HEAD responses still carry Vary: Accept-Encoding without Content-Encoding.
			const identity = await app.inject({
				url: '/assets/bundle-AbCd1234.js',
				headers: { 'accept-encoding': 'identity' },
			});
			expect(identity.statusCode).toBe(200);
			expect(identity.headers['content-encoding']).toBeUndefined();
			expect(identity.headers['vary']).toContain('Accept-Encoding');

			const head = await app.inject({
				method: 'HEAD',
				url: '/assets/bundle-AbCd1234.js',
				headers: { 'accept-encoding': 'br, gzip' },
			});
			expect(head.statusCode).toBe(200);
			expect(head.headers['content-encoding']).toBeUndefined();
			expect(head.headers['vary']).toContain('Accept-Encoding');

			// Weak ETag conditional request returns 304 cleanly and keeps Vary: Accept-Encoding.
			const etag = br.headers['etag'] as string;
			expect(etag).toBeTruthy();
			const notModified = await app.inject({
				url: '/assets/bundle-AbCd1234.js',
				headers: { 'accept-encoding': 'br, gzip', 'if-none-match': etag },
			});
			expect(notModified.statusCode).toBe(304);
			expect(notModified.headers['vary']).toContain('Accept-Encoding');
		} finally {
			await app.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('respects the 2 MiB sharedCompressedCache cap and clears on clearSharedCompressedCache (UF-8)', async () => {
		clearSharedCompressedCache();
		expect(MAX_CACHE_BYTES).toBe(2 * 1024 * 1024);
		expect(MAX_CACHEABLE_ASSET_BYTES).toBe(1 * 1024 * 1024);

		const app = Fastify({ logger: false });
		// Build ~900 KiB high-entropy JS payloads so each compressed buffer is ~730 KiB
		// (under the 1 MiB per-asset cap, while 3 combined exceed the 2 MiB total cap
		// and force LRU eviction).
		const makeIncompressibleJs = (seed: number, bytes: number) => {
			const buf = Buffer.alloc(bytes);
			let x = (seed + 1) >>> 0;
			for (let i = 0; i < bytes; i++) {
				x ^= x << 13;
				x ^= x >>> 17;
				x ^= x << 5;
				buf[i] = 33 + (Math.abs(x) % 90);
			}
			return buf.toString('ascii');
		};
		const payloads = [
			makeIncompressibleJs(1, 900 * 1024),
			makeIncompressibleJs(2, 900 * 1024),
			makeIncompressibleJs(3, 900 * 1024),
		];
		const streamReads = [0, 0, 0];
		await app.register(async (scope) => {
			registerAssetCompression(scope);
			for (let i = 0; i < payloads.length; i++) {
				scope.get(`/assets/chunk${i}-AbCd1234.js`, async (_req, reply) => {
					reply.header('Content-Type', 'application/javascript; charset=utf-8');
					reply.header('ETag', `"etag-${i}"`);
					let pushed = false;
					return new Readable({
						read() {
							if (!pushed) {
								pushed = true;
								streamReads[i]++;
								this.push(payloads[i]);
								this.push(null);
							}
						},
					});
				});
			}
		});
		try {
			const compressedSizes: number[] = [];
			// Populate chunk 0 and chunk 1 (both fit under 2 MiB).
			for (let i = 0; i < 2; i++) {
				const res = await app.inject({
					url: `/assets/chunk${i}-AbCd1234.js`,
					headers: { 'accept-encoding': 'br' },
				});
				expect(res.statusCode).toBe(200);
				expect(res.headers['content-encoding']).toBe('br');
				compressedSizes[i] = res.rawPayload.length;
				expect(compressedSizes[i]).toBeLessThanOrEqual(MAX_CACHEABLE_ASSET_BYTES);
			}
			expect(streamReads).toEqual([1, 1, 0]);
			expect(getSharedCompressedCacheStats()).toMatchObject({
				entries: 2,
				bytes: compressedSizes[0] + compressedSizes[1],
			});

			// Touch chunk 0 (cache hit) so chunk 1 becomes the least recently used entry.
			const touch0 = await app.inject({
				url: '/assets/chunk0-AbCd1234.js',
				headers: { 'accept-encoding': 'br' },
			});
			expect(touch0.statusCode).toBe(200);
			expect(touch0.headers['content-encoding']).toBe('br');
			expect(streamReads[0]).toBe(1);

			// Request chunk 2: combined compressed size exceeds 2 MiB, so chunk 2 is admitted
			// and chunk 1 (LRU) is evicted while chunk 0 remains cached.
			const res2 = await app.inject({
				url: '/assets/chunk2-AbCd1234.js',
				headers: { 'accept-encoding': 'br' },
			});
			expect(res2.statusCode).toBe(200);
			expect(res2.headers['content-encoding']).toBe('br');
			compressedSizes[2] = res2.rawPayload.length;
			expect(compressedSizes[2]).toBeLessThanOrEqual(MAX_CACHEABLE_ASSET_BYTES);
			expect(compressedSizes[0] + compressedSizes[1] + compressedSizes[2]).toBeGreaterThan(
				MAX_CACHE_BYTES
			);

			const stats = getSharedCompressedCacheStats();
			expect(stats.bytes).toBeLessThanOrEqual(MAX_CACHE_BYTES);
			expect(stats.entries).toBe(2);
			expect(stats.bytes).toBe(compressedSizes[0] + compressedSizes[2]);

			// Confirm chunk 2 (newest) and chunk 0 (recently used) hit cache without re-reading.
			const hit2 = await app.inject({
				url: '/assets/chunk2-AbCd1234.js',
				headers: { 'accept-encoding': 'br' },
			});
			expect(hit2.statusCode).toBe(200);
			expect(streamReads[2]).toBe(1);

			const hit0 = await app.inject({
				url: '/assets/chunk0-AbCd1234.js',
				headers: { 'accept-encoding': 'br' },
			});
			expect(hit0.statusCode).toBe(200);
			expect(streamReads[0]).toBe(1);

			// Confirm chunk 1 (LRU) was evicted and must be re-read on request.
			const miss1 = await app.inject({
				url: '/assets/chunk1-AbCd1234.js',
				headers: { 'accept-encoding': 'br' },
			});
			expect(miss1.statusCode).toBe(200);
			expect(streamReads[1]).toBe(2);

			clearSharedCompressedCache();
			expect(getSharedCompressedCacheStats()).toMatchObject({ entries: 0, bytes: 0 });
		} finally {
			clearSharedCompressedCache();
			await app.close();
		}
	});

	it('does not repopulate sharedCompressedCache when an in-flight stream settles after clearSharedCompressedCache', async () => {
		clearSharedCompressedCache();
		const app = Fastify({ logger: false });
		let releaseTail: (() => void) | null = null;
		let streamPiped!: () => void;
		const resetStreamBarrier = () =>
			new Promise<void>((resolve) => {
				streamPiped = resolve;
			});
		let streamPipedPromise = resetStreamBarrier();

		await app.register(async (scope) => {
			registerAssetCompression(scope);
			scope.get('/assets/inflight-AbCd1234.js', async (_req, reply) => {
				reply.header('Content-Type', 'application/javascript; charset=utf-8');
				reply.header('ETag', '"inflight-1"');
				let sentHead = false;
				const stream = new Readable({
					read() {
						if (!sentHead) {
							sentHead = true;
							// read() runs only after onSend has captured cacheGeneration and piped
							// the source into the compressor.
							this.push(largeJs.slice(0, 2000));
							releaseTail = () => {
								this.push(largeJs.slice(2000));
								this.push(null);
							};
							streamPiped();
						}
					},
				});
				return stream;
			});
		});

		try {
			const pendingResponse = app.inject({
				url: '/assets/inflight-AbCd1234.js',
				headers: { 'accept-encoding': 'br' },
			});

			await streamPipedPromise;
			// Clear the cache while compression is genuinely in flight (simulating WebServer.stop()).
			clearSharedCompressedCache();

			releaseTail!();
			const res = await pendingResponse;

			expect(res.statusCode).toBe(200);
			expect(res.headers['content-encoding']).toBe('br');
			expect(brotliDecompressSync(res.rawPayload).toString('utf8')).toBe(largeJs);
			expect(getSharedCompressedCacheStats()).toMatchObject({ entries: 0, bytes: 0 });

			// A new request started after the clear still populates the cache normally.
			streamPipedPromise = resetStreamBarrier();
			const nextResponse = app.inject({
				url: '/assets/inflight-AbCd1234.js',
				headers: { 'accept-encoding': 'br' },
			});
			await streamPipedPromise;
			releaseTail!();
			const res2 = await nextResponse;
			expect(res2.statusCode).toBe(200);
			expect(getSharedCompressedCacheStats().entries).toBe(1);
		} finally {
			clearSharedCompressedCache();
			await app.close();
		}
	});
});

describe('registerResponseCompression (UF-7)', () => {
	it('compresses GET 200 /api/* JSON and /desktop/ HTML with br/gzip + Vary, and excludes /auth/* and errors', async () => {
		const app = Fastify({ logger: false });
		registerResponseCompression(app);
		const bigJson = {
			sessions: Array.from({ length: 20 }, (_, i) => ({
				id: `session-${i}`,
				name: `Agent Session ${i}`,
				cwd: `/workspace/project-${i}/subdir`,
				state: 'idle',
			})),
		};
		const bigHtml = `<!doctype html><html><head><title>Maestro</title></head><body>${'<p>Maestro Desktop</p>'.repeat(120)}</body></html>`;
		app.get('/tok/api/sessions', async (_req, reply) => {
			reply.header('ETag', '"strong-etag"');
			return bigJson;
		});
		app.get('/tok/api/not-modified', async (_req, reply) => {
			reply.header('ETag', 'W/"rev1"');
			return reply.code(304).send();
		});
		app.get('/tok/desktop/', async (_req, reply) => {
			return reply.type('text/html; charset=utf-8').send(bigHtml);
		});
		app.get('/tok/auth/login', async (_req, reply) => {
			return reply.type('text/html; charset=utf-8').send(bigHtml);
		});
		app.get('/tok/login', async (_req, reply) => {
			return reply.type('text/html; charset=utf-8').send(bigHtml);
		});
		app.get('/tok/api/error', async (_req, reply) => {
			return reply.code(500).send({ error: 'boom', detail: 'x'.repeat(2000) });
		});
		app.get('/tok/api/tiny', async () => ({ ok: true }));

		try {
			const brJson = await app.inject({
				url: '/tok/api/sessions',
				headers: { 'accept-encoding': 'gzip, br' },
			});
			expect(brJson.statusCode).toBe(200);
			expect(brJson.headers['content-encoding']).toBe('br');
			expect(brJson.headers.vary).toContain('Accept-Encoding');
			expect(brJson.headers.etag).toBe('W/"strong-etag"');
			expect(Number(brJson.headers['content-length'])).toBe(brJson.rawPayload.length);
			expect(JSON.parse(brotliDecompressSync(brJson.rawPayload).toString('utf8'))).toEqual(bigJson);

			const gzHtml = await app.inject({
				url: '/tok/desktop/',
				headers: { 'accept-encoding': 'gzip' },
			});
			expect(gzHtml.statusCode).toBe(200);
			expect(gzHtml.headers['content-encoding']).toBe('gzip');
			expect(gzHtml.headers.vary).toContain('Accept-Encoding');
			expect(gunzipSync(gzHtml.rawPayload).toString('utf8')).toBe(bigHtml);

			// 304 keeps Vary: Accept-Encoding with no Content-Encoding.
			const notMod = await app.inject({
				url: '/tok/api/not-modified',
				headers: { 'accept-encoding': 'br, gzip' },
			});
			expect(notMod.statusCode).toBe(304);
			expect(notMod.headers.vary).toContain('Accept-Encoding');
			expect(notMod.headers['content-encoding']).toBeUndefined();

			// /auth/* and errors >= 300 and tiny payloads are never compressed.
			const authRes = await app.inject({
				url: '/tok/auth/login',
				headers: { 'accept-encoding': 'br, gzip' },
			});
			expect(authRes.statusCode).toBe(200);
			expect(authRes.headers['content-encoding']).toBeUndefined();

			const loginPageRes = await app.inject({
				url: '/tok/login',
				headers: { 'accept-encoding': 'br, gzip' },
			});
			expect(loginPageRes.statusCode).toBe(200);
			expect(loginPageRes.headers['content-encoding']).toBeUndefined();

			const errRes = await app.inject({
				url: '/tok/api/error',
				headers: { 'accept-encoding': 'br, gzip' },
			});
			expect(errRes.statusCode).toBe(500);
			expect(errRes.headers['content-encoding']).toBeUndefined();

			const tinyRes = await app.inject({
				url: '/tok/api/tiny',
				headers: { 'accept-encoding': 'br, gzip' },
			});
			expect(tinyRes.statusCode).toBe(200);
			expect(tinyRes.headers['content-encoding']).toBeUndefined();
		} finally {
			await app.close();
		}
	});
});
