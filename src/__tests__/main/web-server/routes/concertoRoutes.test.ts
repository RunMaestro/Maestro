/**
 * Tests for ConcertoRoutes
 *
 * The web-desktop browser bundle cannot resolve the `maestro-concerto://`
 * scheme the Electron app serves HTML Movements from, so the web server exposes
 * the same documents over HTTP (#1442). The document body and, crucially, the
 * sandboxing headers must match the custom-scheme handler exactly.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { brotliCompressMock, gzipMock } = vi.hoisted(() => ({
	brotliCompressMock: vi.fn(),
	gzipMock: vi.fn(),
}));

vi.mock('node:zlib', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:zlib')>();
	brotliCompressMock.mockImplementation((...args: Parameters<typeof actual.brotliCompress>) =>
		actual.brotliCompress(...args)
	);
	gzipMock.mockImplementation((...args: Parameters<typeof actual.gzip>) => actual.gzip(...args));
	return {
		...actual,
		brotliCompress: brotliCompressMock,
		gzip: gzipMock,
	};
});

import { ConcertoRoutes } from '../../../../main/web-server/routes/concertoRoutes';
import {
	applyMovementHtmlPayload,
	clearConcertoHtmlDocumentsForTests,
	CONCERTO_HTML_CSP,
	CODEX_VISUALIZATION_CSP,
	registerCodexVisualizationDocument,
} from '../../../../main/concerto-html';

const CONCERTO_TOKEN = 'concerto-token-abc';
const ROUTE = `/${CONCERTO_TOKEN}/concerto/render`;

function createMockFastify() {
	const routes = new Map<string, Function>();
	return {
		get: vi.fn((path: string, handler: Function) => {
			routes.set(`GET:${path}`, handler);
		}),
		getHandler: (path: string) => routes.get(`GET:${path}`),
		routes,
	};
}

function createMockReply() {
	const state: { code?: number; headers?: Record<string, string>; body?: unknown } = {};
	const reply: any = {
		code: vi.fn((value: number) => {
			state.code = value;
			return reply;
		}),
		type: vi.fn().mockReturnThis(),
		headers: vi.fn((value: Record<string, string>) => {
			state.headers = value;
			return reply;
		}),
		send: vi.fn((value: unknown) => {
			state.body = value;
			return reply;
		}),
		state,
	};
	return reply;
}

describe('ConcertoRoutes', () => {
	let concertoRoutes: ConcertoRoutes;
	let mockFastify: ReturnType<typeof createMockFastify>;

	beforeEach(() => {
		vi.clearAllMocks();
		clearConcertoHtmlDocumentsForTests();
		concertoRoutes = new ConcertoRoutes(CONCERTO_TOKEN);
		mockFastify = createMockFastify();
		concertoRoutes.registerRoutes(mockFastify as any);
	});

	it('registers the render route behind the concerto token', () => {
		expect(mockFastify.getHandler(ROUTE)).toBeDefined();
	});

	it('serves a registered document with the same policy headers as the protocol handler', async () => {
		const html = '<style>b{color:red}</style><button>Buy</button><script>window.ok=1</script>';
		applyMovementHtmlPayload({ op: 'add', id: 'mockup', viewType: 'html', body: html });

		const reply = createMockReply();
		await mockFastify.getHandler(ROUTE)!(
			{ query: { surface: 'movement', id: 'mockup', revision: '1' } },
			reply
		);

		expect(reply.state.code).toBeUndefined();
		expect(reply.state.body).toContain(html);
		expect(reply.state.headers?.['content-security-policy']).toBe(CONCERTO_HTML_CSP);
		expect(reply.state.headers?.['content-type']).toBe('text/html; charset=utf-8');
		expect(reply.state.headers?.['cache-control']).toBe('no-store');
		expect(reply.state.headers?.['x-content-type-options']).toBe('nosniff');
	});

	it('rejects an unknown surface', async () => {
		const reply = createMockReply();
		await mockFastify.getHandler(ROUTE)!({ query: { surface: 'stage', id: 'mockup' } }, reply);
		expect(reply.state.code).toBe(400);
	});

	it('rejects a missing id', async () => {
		const reply = createMockReply();
		await mockFastify.getHandler(ROUTE)!({ query: { surface: 'movement' } }, reply);
		expect(reply.state.code).toBe(400);
	});

	it('404s a document that is not registered', async () => {
		const reply = createMockReply();
		await mockFastify.getHandler(ROUTE)!({ query: { surface: 'movement', id: 'gone' } }, reply);
		expect(reply.state.code).toBe(404);
	});

	it('serves a visualization with the visualization policy', async () => {
		const revision = registerCodexVisualizationDocument('viz', '<p>chart</p>');
		const reply = createMockReply();
		await mockFastify.getHandler(ROUTE)!(
			{ query: { surface: 'visualization', id: 'viz', revision: String(revision) } },
			reply
		);
		expect(reply.state.body).toContain('<p>chart</p>');
		expect(reply.state.headers?.['content-security-policy']).toBe(CODEX_VISUALIZATION_CSP);
	});

	it('serves a visualization under its own registered policy, as the scheme handler does', async () => {
		const revision = registerCodexVisualizationDocument('viz', '<p>chart</p>', 'csp-from-plugin');
		const reply = createMockReply();
		await mockFastify.getHandler(ROUTE)!(
			{ query: { surface: 'visualization', id: 'viz', revision: String(revision) } },
			reply
		);
		expect(reply.state.headers?.['content-security-policy']).toBe('csp-from-plugin');
	});

	it('serves ETag/304 and BREACH-safe Brotli/Gzip compression on Concerto HTML documents', async () => {
		const { brotliDecompressSync, gunzipSync } = await import('node:zlib');
		const largeHtml = `<section>${'<p>Concerto panel content</p>'.repeat(100)}</section>`;
		applyMovementHtmlPayload({ op: 'add', id: 'large-mockup', viewType: 'html', body: largeHtml });

		const brReply = createMockReply();
		await mockFastify.getHandler(ROUTE)!(
			{
				query: { surface: 'movement', id: 'large-mockup', revision: '1' },
				headers: { 'accept-encoding': 'gzip, br' },
			},
			brReply
		);
		expect(brReply.state.headers?.['content-encoding']).toBe('br');
		expect(brReply.state.headers?.vary).toBe('Accept-Encoding');
		expect(brReply.state.headers?.etag).toMatch(/^W\/"/);
		expect(Buffer.isBuffer(brReply.state.body)).toBe(true);
		expect(brotliDecompressSync(brReply.state.body as Buffer).toString('utf8')).toContain(
			largeHtml
		);

		const gzipReply = createMockReply();
		await mockFastify.getHandler(ROUTE)!(
			{
				query: { surface: 'movement', id: 'large-mockup', revision: '1' },
				headers: { 'accept-encoding': 'gzip' },
			},
			gzipReply
		);
		expect(gzipReply.state.headers?.['content-encoding']).toBe('gzip');
		expect(gunzipSync(gzipReply.state.body as Buffer).toString('utf8')).toContain(largeHtml);

		const notModifiedReply = createMockReply();
		await mockFastify.getHandler(ROUTE)!(
			{
				query: { surface: 'movement', id: 'large-mockup', revision: '1' },
				headers: { 'if-none-match': brReply.state.headers?.etag },
			},
			notModifiedReply
		);
		expect(notModifiedReply.state.code).toBe(304);
	});

	it('deduplicates concurrent cold compression via single-flight promise and cleans up on settlement', async () => {
		const { brotliDecompressSync } = await import('node:zlib');
		const coldHtml = `<article>${'<p>Concurrent cold concerto payload</p>'.repeat(120)}</article>`;
		applyMovementHtmlPayload({
			op: 'add',
			id: 'cold-singleflight',
			viewType: 'html',
			body: coldHtml,
		});

		brotliCompressMock.mockClear();
		const replyA = createMockReply();
		const replyB = createMockReply();
		const handler = mockFastify.getHandler(ROUTE)!;
		const req = {
			query: { surface: 'movement', id: 'cold-singleflight', revision: '1' },
			headers: { 'accept-encoding': 'br' },
		};

		await Promise.all([handler(req, replyA), handler(req, replyB)]);

		expect(brotliCompressMock).toHaveBeenCalledTimes(1);
		expect(replyA.state.body).toBe(replyB.state.body);
		expect(brotliDecompressSync(replyA.state.body as Buffer).toString('utf8')).toContain(coldHtml);

		// Failure removes the in-flight entry so a retry compresses cleanly instead of sticking on a rejected promise.
		const retryHtml = `<article>${'<p>Retry after compression error</p>'.repeat(120)}</article>`;
		applyMovementHtmlPayload({ op: 'add', id: 'cold-retry', viewType: 'html', body: retryHtml });
		brotliCompressMock.mockImplementationOnce(
			(_buf: unknown, _opts: unknown, cb: (err: Error | null) => void) => {
				cb(new Error('transient zlib failure'));
			}
		);
		const retryReq = {
			query: { surface: 'movement', id: 'cold-retry', revision: '1' },
			headers: { 'accept-encoding': 'br' },
		};
		await expect(handler(retryReq, createMockReply())).rejects.toThrow('transient zlib failure');

		const recoveredReply = createMockReply();
		await handler(retryReq, recoveredReply);
		expect(recoveredReply.state.headers?.['content-encoding']).toBe('br');
		expect(brotliDecompressSync(recoveredReply.state.body as Buffer).toString('utf8')).toContain(
			retryHtml
		);
	});
});
