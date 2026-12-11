import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import {
	negotiateAssetEncoding,
	registerAssetCompression,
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
});
