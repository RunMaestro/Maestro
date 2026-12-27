/**
 * Tests for StaticRoutes
 *
 * Static Routes serve the web-desktop interface (the default browser UI),
 * PWA files, and security redirects. Routes are protected by a security token
 * prefix.
 *
 * Routes tested:
 * - / - Redirect to website (no access without token)
 * - /health - Health check endpoint
 * - /:token - Invalid token catch-all, redirect to website
 * - /$TOKEN - Web-desktop interface served from the web-desktop bundle
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import Fastify, { type FastifyInstance } from 'fastify';
import {
	clearStaticRouteCaches,
	getStaticRouteCacheStats,
	StaticRoutes,
} from '../../../../main/web-server/routes/staticRoutes';
import { registerResponseCompression } from '../../../../main/web-server/asset-compression';
import { WEB_LOGIN_PATHS } from '../../../../shared/webLogin';

// Web Login. The policy itself is exercised in its own suite; here it is a
// switch, so every pre-existing test keeps running with the gate off and the
// gate tests below can turn it on without a users store or an Encore flag.
const { webLogin, fsHooks } = vi.hoisted(() => ({
	webLogin: {
		required: false,
		cli: false,
		user: undefined as { id: string; username: string; displayName: string } | undefined,
	},
	fsHooks: {
		readFile: null as ((targetPath: unknown, ...rest: unknown[]) => unknown) | null,
	},
}));

vi.mock('fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs/promises')>();
	return {
		...actual,
		readFile: (...args: Parameters<typeof actual.readFile>) =>
			fsHooks.readFile ? fsHooks.readFile(...args) : actual.readFile(...args),
	};
});

const encore = vi.hoisted(() => ({ aCappella: true }));
vi.mock('../../../../main/stores/getters', () => ({
	isSettingsEncoreFeatureEnabled: (flag: string) => flag === 'aCappella' && encore.aCappella,
}));

vi.mock('../../../../main/web-server/auth/web-login-policy', () => ({
	resolveWebRequestAuth: () => ({
		required: webLogin.required,
		user: webLogin.user,
		sessionId: webLogin.user ? 'sid' : undefined,
		cli: webLogin.cli,
	}),
	isWebRequestAuthorized: (auth: { required: boolean; cli: boolean; user?: unknown }) =>
		!auth.required || auth.cli || auth.user !== undefined,
}));

/**
 * Mock Fastify instance with route registration tracking
 */
function createMockFastify() {
	const routes: Map<string, { handler: Function }> = new Map();

	return {
		get: vi.fn((path: string, handler: Function) => {
			routes.set(`GET:${path}`, { handler });
		}),
		getRoute: (method: string, path: string) => routes.get(`${method}:${path}`),
		routes,
	};
}

/**
 * Mock reply object
 */
function createMockReply() {
	const reply: any = {
		code: vi.fn().mockReturnThis(),
		send: vi.fn().mockReturnThis(),
		type: vi.fn().mockReturnThis(),
		header: vi.fn().mockReturnThis(),
		redirect: vi.fn().mockReturnThis(),
	};
	return reply;
}

describe('StaticRoutes', () => {
	const securityToken = 'test-token-123';
	const webAssetsPath = '/path/to/web/assets';
	const webDesktopPath = '/path/to/web-desktop';
	const concertoToken = 'test-concerto-token';

	let staticRoutes: StaticRoutes;
	let mockFastify: ReturnType<typeof createMockFastify>;

	beforeEach(() => {
		vi.clearAllMocks();
		webLogin.required = false;
		webLogin.cli = false;
		webLogin.user = undefined;
		staticRoutes = new StaticRoutes(securityToken, webAssetsPath, webDesktopPath, concertoToken);
		mockFastify = createMockFastify();
		staticRoutes.registerRoutes(mockFastify as any);
	});

	describe('Route Registration', () => {
		it('should register all static routes', () => {
			// 13 routes: /, /health, /og.png, manifest.json, sw.js, token root,
			// token root/, /desktop, /desktop/, /acappella, /acappella/,
			// session/:id, /:token
			expect(mockFastify.get).toHaveBeenCalledTimes(13);
		});

		it('should register routes with correct paths', () => {
			expect(mockFastify.routes.has('GET:/')).toBe(true);
			expect(mockFastify.routes.has('GET:/health')).toBe(true);
			// The social card is deliberately NOT under the token prefix, so that
			// the security token stays out of an image URL chat clients cache.
			expect(mockFastify.routes.has('GET:/og.png')).toBe(true);
			expect(mockFastify.routes.has(`GET:/${securityToken}/manifest.json`)).toBe(true);
			expect(mockFastify.routes.has(`GET:/${securityToken}/sw.js`)).toBe(true);
			expect(mockFastify.routes.has(`GET:/${securityToken}`)).toBe(true);
			expect(mockFastify.routes.has(`GET:/${securityToken}/`)).toBe(true);
			expect(mockFastify.routes.has(`GET:/${securityToken}/desktop`)).toBe(true);
			expect(mockFastify.routes.has(`GET:/${securityToken}/desktop/`)).toBe(true);
			expect(mockFastify.routes.has(`GET:/${securityToken}/acappella`)).toBe(true);
			expect(mockFastify.routes.has(`GET:/${securityToken}/acappella/`)).toBe(true);
			expect(mockFastify.routes.has(`GET:/${securityToken}/session/:sessionId`)).toBe(true);
			expect(mockFastify.routes.has('GET:/:token')).toBe(true);
		});
	});

	describe('GET / (Root Redirect)', () => {
		it('should redirect to website', async () => {
			const route = mockFastify.getRoute('GET', '/');
			const reply = createMockReply();
			await route!.handler({}, reply);

			expect(reply.redirect).toHaveBeenCalledWith('https://runmaestro.ai', 302);
		});
	});

	describe('GET /health', () => {
		it('should return health status', async () => {
			const route = mockFastify.getRoute('GET', '/health');
			const result = await route!.handler();

			expect(result.status).toBe('ok');
			expect(result.timestamp).toBeDefined();
		});
	});

	describe('Null path handling', () => {
		it('should return 404 for manifest.json when webAssetsPath is null', async () => {
			const noAssetsRoutes = new StaticRoutes(securityToken, null, webDesktopPath, concertoToken);
			const noAssetsFastify = createMockFastify();
			noAssetsRoutes.registerRoutes(noAssetsFastify as any);

			const route = noAssetsFastify.getRoute('GET', `/${securityToken}/manifest.json`);
			const reply = createMockReply();
			await route!.handler({}, reply);

			expect(reply.code).toHaveBeenCalledWith(404);
		});

		it('should return 404 for sw.js when webAssetsPath is null', async () => {
			const noAssetsRoutes = new StaticRoutes(securityToken, null, webDesktopPath, concertoToken);
			const noAssetsFastify = createMockFastify();
			noAssetsRoutes.registerRoutes(noAssetsFastify as any);

			const route = noAssetsFastify.getRoute('GET', `/${securityToken}/sw.js`);
			const reply = createMockReply();
			await route!.handler({}, reply);

			expect(reply.code).toHaveBeenCalledWith(404);
		});

		it('should return 503 for the token root when the web-desktop bundle is missing', async () => {
			const noDesktopRoutes = new StaticRoutes(securityToken, webAssetsPath, null, concertoToken);
			const noDesktopFastify = createMockFastify();
			noDesktopRoutes.registerRoutes(noDesktopFastify as any);

			const route = noDesktopFastify.getRoute('GET', `/${securityToken}`);
			const reply = createMockReply();
			await route!.handler({}, reply);

			expect(reply.code).toHaveBeenCalledWith(503);
			expect(reply.send).toHaveBeenCalledWith(
				expect.objectContaining({ error: 'Service Unavailable' })
			);
		});
	});

	describe('GET /:token (Invalid Token Catch-all)', () => {
		it('should redirect to website for invalid token', async () => {
			const route = mockFastify.getRoute('GET', '/:token');
			const reply = createMockReply();
			await route!.handler({ params: { token: 'invalid-token' } }, reply);

			expect(reply.redirect).toHaveBeenCalledWith('https://runmaestro.ai', 302);
		});
	});

	describe('Security Token Validation', () => {
		it('should use provided security token in routes', () => {
			const customToken = 'custom-secure-token-456';
			const customRoutes = new StaticRoutes(
				customToken,
				webAssetsPath,
				webDesktopPath,
				concertoToken
			);
			const customFastify = createMockFastify();
			customRoutes.registerRoutes(customFastify as any);

			expect(customFastify.routes.has(`GET:/${customToken}`)).toBe(true);
			expect(customFastify.routes.has(`GET:/${customToken}/desktop`)).toBe(true);
			expect(customFastify.routes.has(`GET:/${customToken}/manifest.json`)).toBe(true);
			expect(customFastify.routes.has(`GET:/${customToken}/sw.js`)).toBe(true);
			expect(customFastify.routes.has(`GET:/${customToken}/session/:sessionId`)).toBe(true);
		});
	});

	describe('Web-desktop index serving', () => {
		it('should serve the web-desktop index with token-prefixed desktop asset paths', async () => {
			const tempRoot = mkdtempSync(path.join(tmpdir(), 'maestro-static-routes-'));
			const tempDesktopPath = path.join(tempRoot, 'web-desktop');
			const tempIndexPath = path.join(tempDesktopPath, 'index.html');

			mkdirSync(tempDesktopPath, { recursive: true });

			try {
				writeFileSync(
					tempIndexPath,
					'<!doctype html><html><head><script type="module" src="./assets/main-old.js"></script></head><body></body></html>',
					'utf8'
				);

				const freshRoutes = new StaticRoutes(
					securityToken,
					webAssetsPath,
					tempDesktopPath,
					concertoToken
				);
				const freshFastify = createMockFastify();
				freshRoutes.registerRoutes(freshFastify as any);

				const route = freshFastify.getRoute('GET', `/${securityToken}`);
				const firstReply = createMockReply();
				await route!.handler({}, firstReply);

				expect(firstReply.type).toHaveBeenCalledWith('text/html');
				expect(firstReply.send).toHaveBeenCalledWith(
					expect.stringContaining(`/${securityToken}/desktop/assets/main-old.js`)
				);
				// Config is injected so the electron-shim can open the WS bridge.
				expect(firstReply.send).toHaveBeenCalledWith(expect.stringContaining('__MAESTRO_CONFIG__'));
				// ...including the Concerto document token, which the renderer needs
				// to point an HTML Movement's iframe at a URL a browser can load.
				expect(firstReply.send).toHaveBeenCalledWith(
					expect.stringContaining(`concertoToken: "${concertoToken}"`)
				);
				// PWA manifest and iOS home-screen icon are wired into the page,
				// token-prefixed to match their HTTP-served routes.
				expect(firstReply.send).toHaveBeenCalledWith(
					expect.stringContaining(`<link rel="manifest" href="/${securityToken}/manifest.json" />`)
				);
				expect(firstReply.send).toHaveBeenCalledWith(
					expect.stringContaining(
						`<link rel="icon" href="/${securityToken}/icons/icon-192x192.png" />`
					)
				);
				expect(firstReply.send).toHaveBeenCalledWith(
					expect.stringContaining(
						`<link rel="apple-touch-icon" href="/${securityToken}/icons/icon-192x192.png" />`
					)
				);

				// Read fresh from disk so rebuilt asset hashes are reflected immediately.
				writeFileSync(
					tempIndexPath,
					'<!doctype html><html><head><script type="module" src="./assets/main-new.js"></script></head><body></body></html>',
					'utf8'
				);

				const secondReply = createMockReply();
				await route!.handler({}, secondReply);

				expect(secondReply.send).toHaveBeenCalledWith(
					expect.stringContaining(`/${securityToken}/desktop/assets/main-new.js`)
				);
			} finally {
				rmSync(tempRoot, { recursive: true, force: true });
			}
		});

		it('should serve the same desktop index from the legacy /desktop alias', async () => {
			const tempRoot = mkdtempSync(path.join(tmpdir(), 'maestro-static-routes-'));
			const tempDesktopPath = path.join(tempRoot, 'web-desktop');
			const tempIndexPath = path.join(tempDesktopPath, 'index.html');

			mkdirSync(tempDesktopPath, { recursive: true });

			try {
				writeFileSync(
					tempIndexPath,
					'<!doctype html><html><head><script type="module" src="./assets/main.js"></script></head><body></body></html>',
					'utf8'
				);

				const freshRoutes = new StaticRoutes(
					securityToken,
					webAssetsPath,
					tempDesktopPath,
					concertoToken
				);
				const freshFastify = createMockFastify();
				freshRoutes.registerRoutes(freshFastify as any);

				const route = freshFastify.getRoute('GET', `/${securityToken}/desktop`);
				const reply = createMockReply();
				await route!.handler({}, reply);

				expect(reply.type).toHaveBeenCalledWith('text/html');
				expect(reply.send).toHaveBeenCalledWith(
					expect.stringContaining(`/${securityToken}/desktop/assets/main.js`)
				);
			} finally {
				rmSync(tempRoot, { recursive: true, force: true });
			}
		});
	});

	describe('GET /$TOKEN/acappella (reference client)', () => {
		it('answers as an unknown route while A Cappella is off', async () => {
			encore.aCappella = false;
			try {
				const route = mockFastify.getRoute('GET', `/${securityToken}/acappella`);
				const reply = createMockReply();
				await route!.handler({}, reply);

				expect(reply.code).toHaveBeenCalledWith(404);
				expect(reply.send).toHaveBeenCalledWith({ error: 'Not Found' });
			} finally {
				encore.aCappella = true;
			}
		});

		it('serves the reference client page with its assets repointed', async () => {
			const tempRoot = mkdtempSync(path.join(tmpdir(), 'maestro-static-routes-'));
			const tempDesktopPath = path.join(tempRoot, 'web-desktop');
			const clientDir = path.join(tempDesktopPath, 'acappella-client');

			mkdirSync(clientDir, { recursive: true });

			try {
				// Vite emits `../assets/` for a page one directory down from the bundle
				// root, which is why the desktop index's `./assets/` rewrite alone was
				// not enough.
				writeFileSync(
					path.join(clientDir, 'index.html'),
					'<!doctype html><html><head><script type="module" src="../assets/acappella-client.js"></script></head><body></body></html>',
					'utf8'
				);

				const freshRoutes = new StaticRoutes(
					securityToken,
					webAssetsPath,
					tempDesktopPath,
					concertoToken
				);
				const freshFastify = createMockFastify();
				freshRoutes.registerRoutes(freshFastify as any);

				const route = freshFastify.getRoute('GET', `/${securityToken}/acappella`);
				const reply = createMockReply();
				await route!.handler({}, reply);

				expect(reply.type).toHaveBeenCalledWith('text/html');
				expect(reply.send).toHaveBeenCalledWith(
					expect.stringContaining(`/${securityToken}/desktop/assets/acappella-client.js`)
				);
				// No config injection: the reference client pairs with a code like any
				// other device, and handing it the token would skip the one flow it
				// exists to exercise.
				expect(reply.send).not.toHaveBeenCalledWith(expect.stringContaining('__MAESTRO_CONFIG__'));
			} finally {
				rmSync(tempRoot, { recursive: true, force: true });
			}
		});

		it('returns 503 when the bundle has not been built', async () => {
			const noDesktopRoutes = new StaticRoutes(securityToken, webAssetsPath, null, concertoToken);
			const noDesktopFastify = createMockFastify();
			noDesktopRoutes.registerRoutes(noDesktopFastify as any);

			const route = noDesktopFastify.getRoute('GET', `/${securityToken}/acappella`);
			const reply = createMockReply();
			await route!.handler({}, reply);

			expect(reply.code).toHaveBeenCalledWith(503);
		});
	});

	describe('Social preview card', () => {
		/** Serve the desktop index from a throwaway bundle and return the HTML. */
		async function serveIndexWith(
			request: unknown,
			assetsPath: string | null = webAssetsPath
		): Promise<string> {
			const tempRoot = mkdtempSync(path.join(tmpdir(), 'maestro-og-'));
			const tempDesktopPath = path.join(tempRoot, 'web-desktop');
			mkdirSync(tempDesktopPath, { recursive: true });
			try {
				writeFileSync(
					path.join(tempDesktopPath, 'index.html'),
					'<!doctype html><html><head><title>Maestro</title></head><body></body></html>',
					'utf8'
				);
				const routes = new StaticRoutes(securityToken, assetsPath, tempDesktopPath, concertoToken);
				const fastify = createMockFastify();
				routes.registerRoutes(fastify as any);

				const reply = createMockReply();
				await fastify.getRoute('GET', `/${securityToken}`)!.handler(request, reply);
				return reply.send.mock.calls[0][0] as string;
			} finally {
				rmSync(tempRoot, { recursive: true, force: true });
			}
		}

		it('injects an absolute og:image built from the request host', async () => {
			// A crawler resolves og:image against nothing, so the URL has to name
			// the host the link was actually shared as - which only the request
			// knows, since one server answers on a LAN IP, on localhost, and
			// through a tunnel.
			const html = await serveIndexWith({ headers: { host: '192.168.1.39:8420' } });

			expect(html).toContain('<meta property="og:image" content="http://192.168.1.39:8420/og.png"');
			expect(html).toContain('<meta property="og:title" content="Maestro" />');
			expect(html).toContain('<meta name="twitter:card" content="summary_large_image" />');
		});

		it('keeps the security token out of the card', async () => {
			// Chat clients cache and re-host preview images, so the image URL is
			// the one place the token must not appear.
			const html = await serveIndexWith({ headers: { host: '192.168.1.39:8420' } });
			const metaTags = html.match(/<meta [^>]*>/g) ?? [];

			expect(metaTags.length).toBeGreaterThan(0);
			expect(metaTags.join('')).not.toContain(securityToken);
		});

		it('serves the page without a card when the request names no host', async () => {
			// Degrades to the plain title rather than emitting a card pointing at
			// a guessed origin. The page itself must still load.
			const html = await serveIndexWith({});

			expect(html).not.toContain('og:image');
			expect(html).toContain('__MAESTRO_CONFIG__');
			expect(html).toContain('<title>Maestro</title>');
		});

		it('returns 404 for /og.png when the web assets are not built', async () => {
			const routes = new StaticRoutes(securityToken, null, webDesktopPath, concertoToken);
			const fastify = createMockFastify();
			routes.registerRoutes(fastify as any);

			const reply = createMockReply();
			await fastify.getRoute('GET', '/og.png')!.handler({}, reply);

			expect(reply.code).toHaveBeenCalledWith(404);
		});

		it('answers /og.png rather than the invalid-token redirect', async () => {
			// The one property the mock Fastify above cannot express. `/og.png`
			// and `/:token` both match a single-segment path, and if the
			// parametric route ever won, every crawler asking for the card would
			// be redirected to the marketing site and the preview would render
			// with a hole in it. Fastify resolves static ahead of parametric, so
			// this asserts that ordering against the real router.
			const tempRoot = mkdtempSync(path.join(tmpdir(), 'maestro-og-priority-'));
			let server: FastifyInstance | null = null;
			try {
				writeFileSync(path.join(tempRoot, 'og-image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

				server = Fastify();
				new StaticRoutes(securityToken, tempRoot, webDesktopPath, concertoToken).registerRoutes(
					server
				);
				await server.ready();

				const card = await server.inject({ method: 'GET', url: '/og.png' });
				expect(card.statusCode).toBe(200);
				expect(card.headers['content-type']).toContain('image/png');

				// The catch-all still owns everything else that looks like a token.
				const bogus = await server.inject({ method: 'GET', url: '/not-the-token' });
				expect(bogus.statusCode).toBe(302);
			} finally {
				await server?.close();
				rmSync(tempRoot, { recursive: true, force: true });
			}
		});

		it('serves the card as a cacheable PNG', async () => {
			const tempRoot = mkdtempSync(path.join(tmpdir(), 'maestro-og-asset-'));
			mkdirSync(tempRoot, { recursive: true });
			try {
				const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
				writeFileSync(path.join(tempRoot, 'og-image.png'), bytes);

				const routes = new StaticRoutes(securityToken, tempRoot, webDesktopPath, concertoToken);
				const fastify = createMockFastify();
				routes.registerRoutes(fastify as any);

				const reply = createMockReply();
				await fastify.getRoute('GET', '/og.png')!.handler({}, reply);

				expect(reply.type).toHaveBeenCalledWith('image/png');
				expect(reply.header).toHaveBeenCalledWith(
					'Cache-Control',
					expect.stringContaining('max-age')
				);
				// Sent as bytes, not through the utf-8 string cache - decoding a PNG
				// as text corrupts it.
				const sent = reply.send.mock.calls[0][0];
				expect(Buffer.isBuffer(sent)).toBe(true);
				expect(sent.equals(bytes)).toBe(true);
			} finally {
				rmSync(tempRoot, { recursive: true, force: true });
			}
		});
	});
	/**
	 * The Web Login gate on the HTML surface.
	 *
	 * The index is a DOCUMENT request, so an unauthorized one is redirected to
	 * the form rather than answered 401 - a JSON error body renders as a wall of
	 * text with nothing to click, which is why `web-login-hook.ts` deliberately
	 * leaves these routes to handle themselves.
	 */
	describe('Web Login gate', () => {
		/** Serve the index from a throwaway bundle and return the mock reply. */
		async function serveIndex(request: unknown = { headers: {} }) {
			const tempRoot = mkdtempSync(path.join(tmpdir(), 'maestro-login-gate-'));
			const tempDesktopPath = path.join(tempRoot, 'web-desktop');
			mkdirSync(tempDesktopPath, { recursive: true });
			try {
				writeFileSync(
					path.join(tempDesktopPath, 'index.html'),
					'<!doctype html><html><head><title>Maestro</title></head><body></body></html>',
					'utf8'
				);
				const routes = new StaticRoutes(
					securityToken,
					webAssetsPath,
					tempDesktopPath,
					concertoToken
				);
				const fastify = createMockFastify();
				routes.registerRoutes(fastify as any);
				const reply = createMockReply();
				await fastify
					.getRoute('GET', `/${securityToken}/session/:sessionId`)!
					.handler(request, reply);
				return reply;
			} finally {
				rmSync(tempRoot, { recursive: true, force: true });
			}
		}

		it('redirects an unauthorized document request to the login page, carrying the URL it asked for', async () => {
			webLogin.required = true;
			const asked = `/${securityToken}/session/abc`;

			const reply = await serveIndex({ headers: {}, url: asked });

			expect(reply.redirect).toHaveBeenCalledWith(
				`/${securityToken}/${WEB_LOGIN_PATHS.page}?next=${encodeURIComponent(asked)}`,
				302
			);
			// The bundle is what the gate protects: it must not be served at all.
			expect(reply.send).not.toHaveBeenCalled();
		});

		it('serves the bundle to maestro-cli with no session', async () => {
			webLogin.required = true;
			webLogin.cli = true;

			const reply = await serveIndex();

			expect(reply.redirect).not.toHaveBeenCalled();
			expect(reply.send).toHaveBeenCalled();
		});

		it('injects who the page was served to so the renderer can draw it', async () => {
			webLogin.required = true;
			webLogin.user = { id: 'u1', username: 'ada', displayName: 'Ada L' };

			const html = (await serveIndex()).send.mock.calls[0][0] as string;

			expect(html).toContain('webLoginRequired: true');
			expect(html).toContain('"username":"ada"');
			expect(html).toContain('"displayName":"Ada L"');
		});

		it('reports a null user and a false flag when Web Login is off', async () => {
			const html = (await serveIndex()).send.mock.calls[0][0] as string;

			expect(html).toContain('webLoginRequired: false');
			expect(html).toContain('webLoginUser: null');
		});

		it('escapes a display name that would close the config script element', async () => {
			// The only value in the injected config a person types. JSON.stringify
			// does not escape `<`, so without the guard this ends the <script> and
			// the rest lands in the document as markup.
			webLogin.required = true;
			webLogin.user = { id: 'u1', username: 'ada', displayName: '</script><img src=x>' };

			const html = (await serveIndex()).send.mock.calls[0][0] as string;

			expect(html).not.toContain('</script><img src=x>');
			expect(html).toContain('\\u003c/script>');
		});
	});

	describe('BREACH-safe compression and ETag on PWA static assets only', () => {
		it('serves br/gzip + Vary + ETag/304 for sw.js and manifest.json while leaving token-injected index HTML uncompressed', async () => {
			const { brotliDecompressSync, gunzipSync } = await import('node:zlib');
			const tempRoot = mkdtempSync(path.join(tmpdir(), 'maestro-pwa-compress-'));
			const swContent = `// service worker\n${'self.addEventListener("fetch", () => {});\n'.repeat(60)}`;
			const manifestContent = JSON.stringify({
				name: 'Maestro',
				description: 'x'.repeat(1500),
			});
			const indexContent = `<!doctype html><html><head><title>Maestro</title></head><body>${'x'.repeat(2000)}</body></html>`;
			let server: FastifyInstance | null = null;
			try {
				writeFileSync(path.join(tempRoot, 'sw.js'), swContent, 'utf8');
				writeFileSync(path.join(tempRoot, 'manifest.json'), manifestContent, 'utf8');
				writeFileSync(path.join(tempRoot, 'index.html'), indexContent, 'utf8');

				server = Fastify();
				new StaticRoutes(securityToken, tempRoot, tempRoot, concertoToken).registerRoutes(server);
				await server.ready();

				const swBr = await server.inject({
					method: 'GET',
					url: `/${securityToken}/sw.js`,
					headers: { 'accept-encoding': 'br, gzip' },
				});
				expect(swBr.statusCode).toBe(200);
				expect(swBr.headers['content-encoding']).toBe('br');
				expect(swBr.headers.vary).toBe('Accept-Encoding');
				expect(swBr.headers.etag).toMatch(/^W\/"/);
				expect(brotliDecompressSync(swBr.rawPayload).toString('utf8')).toBe(swContent);

				const sw304 = await server.inject({
					method: 'GET',
					url: `/${securityToken}/sw.js`,
					headers: { 'if-none-match': String(swBr.headers.etag) },
				});
				expect(sw304.statusCode).toBe(304);

				const manifestGzip = await server.inject({
					method: 'GET',
					url: `/${securityToken}/manifest.json`,
					headers: { 'accept-encoding': 'gzip' },
				});
				expect(manifestGzip.statusCode).toBe(200);
				expect(manifestGzip.headers['content-encoding']).toBe('gzip');
				expect(manifestGzip.headers.vary).toBe('Accept-Encoding');
				expect(gunzipSync(manifestGzip.rawPayload).toString('utf8')).toBe(manifestContent);

				// BREACH guard: bare StaticRoutes without response compression leaves HTML uncompressed
				// while still embedding a random 16-32 byte hex HTML comment mask.
				const indexRes = await server.inject({
					method: 'GET',
					url: `/${securityToken}/`,
					headers: { 'accept-encoding': 'br, gzip' },
				});
				expect(indexRes.statusCode).toBe(200);
				expect(indexRes.headers['content-encoding']).toBeUndefined();
				expect(indexRes.body).toContain(securityToken);
				expect(indexRes.body).toMatch(/<!--[0-9a-f]{16,32}--><\/head>/);

				// With registerResponseCompression wired (as in WebServer / Lite), /desktop/ HTML
				// compresses with br/gzip + Vary while preserving the BREACH mask comment.
				const compressedServer = Fastify();
				registerResponseCompression(compressedServer);
				new StaticRoutes(securityToken, tempRoot, tempRoot, concertoToken).registerRoutes(
					compressedServer
				);
				await compressedServer.ready();
				try {
					const desktopBr = await compressedServer.inject({
						method: 'GET',
						url: `/${securityToken}/desktop/`,
						headers: { 'accept-encoding': 'br, gzip' },
					});
					expect(desktopBr.statusCode).toBe(200);
					expect(desktopBr.headers['content-encoding']).toBe('br');
					expect(desktopBr.headers.vary).toContain('Accept-Encoding');
					const decodedHtml = brotliDecompressSync(desktopBr.rawPayload).toString('utf8');
					expect(decodedHtml).toContain(securityToken);
					expect(decodedHtml).toMatch(/<!--[0-9a-f]{16,32}--><\/head>/);
				} finally {
					await compressedServer.close();
				}

				// clearStaticRouteCaches drops all cached static buffers cleanly (UF-8).
				expect(getStaticRouteCacheStats().fileEntries).toBeGreaterThan(0);
				clearStaticRouteCaches();
				expect(getStaticRouteCacheStats()).toEqual({
					fileEntries: 0,
					fileBytes: 0,
					ogImageEntries: 0,
					ogImageBytes: 0,
					indexTemplateEntries: 0,
					indexTemplateBytes: 0,
				});
			} finally {
				await server?.close();
				rmSync(tempRoot, { recursive: true, force: true });
			}
		});

		it('does not repopulate static route caches when in-flight async reads settle after clearStaticRouteCaches', async () => {
			clearStaticRouteCaches();
			const tempRoot = mkdtempSync(path.join(tmpdir(), 'maestro-static-inflight-'));
			const indexPath = path.join(tempRoot, 'index.html');
			const ogPath = path.join(tempRoot, 'og-image.png');
			const htmlBody =
				'<!doctype html><html><head><title>Maestro</title></head><body>ok</body></html>';
			const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
			writeFileSync(indexPath, htmlBody, 'utf8');
			writeFileSync(ogPath, pngBytes);

			let releaseIndexRead!: () => void;
			let indexReadStarted!: () => void;
			const indexReadStartedPromise = new Promise<void>((resolve) => {
				indexReadStarted = resolve;
			});
			let releaseOgRead!: () => void;
			let ogReadStarted!: () => void;
			const ogReadStartedPromise = new Promise<void>((resolve) => {
				ogReadStarted = resolve;
			});

			fsHooks.readFile = (targetPath: unknown) => {
				if (targetPath === indexPath) {
					indexReadStarted();
					return new Promise<string>((resolve) => {
						releaseIndexRead = () => resolve(htmlBody);
					});
				}
				if (targetPath === ogPath) {
					ogReadStarted();
					return new Promise<Buffer>((resolve) => {
						releaseOgRead = () => resolve(pngBytes);
					});
				}
				throw new Error(`Unexpected readFile path: ${String(targetPath)}`);
			};

			try {
				const routes = new StaticRoutes(securityToken, tempRoot, tempRoot, concertoToken);
				const fastify = createMockFastify();
				routes.registerRoutes(fastify as any);

				const indexReply = createMockReply();
				const ogReply = createMockReply();
				const pendingIndex = fastify.getRoute('GET', `/${securityToken}`)!.handler({}, indexReply);
				const pendingOg = fastify.getRoute('GET', '/og.png')!.handler({}, ogReply);

				await Promise.all([indexReadStartedPromise, ogReadStartedPromise]);

				// Clear caches while both async reads are still in flight (simulating WebServer.stop()).
				clearStaticRouteCaches();

				releaseIndexRead();
				releaseOgRead();
				await Promise.all([pendingIndex, pendingOg]);

				// Both in-flight requests still complete normally, without repopulating the cleared caches.
				expect(indexReply.type).toHaveBeenCalledWith('text/html');
				expect(ogReply.type).toHaveBeenCalledWith('image/png');
				expect(getStaticRouteCacheStats()).toEqual({
					fileEntries: 0,
					fileBytes: 0,
					ogImageEntries: 0,
					ogImageBytes: 0,
					indexTemplateEntries: 0,
					indexTemplateBytes: 0,
				});

				// Subsequent requests after clear repopulate caches normally.
				fsHooks.readFile = null;
				const freshReply = createMockReply();
				await fastify.getRoute('GET', `/${securityToken}`)!.handler({}, freshReply);
				expect(getStaticRouteCacheStats().indexTemplateEntries).toBe(1);
			} finally {
				fsHooks.readFile = null;
				clearStaticRouteCaches();
				rmSync(tempRoot, { recursive: true, force: true });
			}
		});

		it('does not inflate fileCacheBytes when compressing an oversized (> 2 MiB) uncached PWA asset', async () => {
			const { brotliDecompressSync, gunzipSync } = await import('node:zlib');
			clearStaticRouteCaches();
			const tempRoot = mkdtempSync(path.join(tmpdir(), 'maestro-pwa-oversized-'));
			// Highly compressible > 2 MiB file: rejected by putFileCache, while its compressed
			// variant is small enough to pass MAX_STATIC_CACHE_BYTES on its own.
			const oversizedSw = `// oversized\n${'a'.repeat(2 * 1024 * 1024 + 1024)}`;
			let server: FastifyInstance | null = null;
			try {
				writeFileSync(path.join(tempRoot, 'sw.js'), oversizedSw, 'utf8');
				server = Fastify();
				new StaticRoutes(securityToken, tempRoot, tempRoot, concertoToken).registerRoutes(server);
				await server.ready();

				const br1 = await server.inject({
					method: 'GET',
					url: `/${securityToken}/sw.js`,
					headers: { 'accept-encoding': 'br' },
				});
				expect(br1.statusCode).toBe(200);
				expect(br1.headers['content-encoding']).toBe('br');
				expect(brotliDecompressSync(br1.rawPayload).toString('utf8')).toBe(oversizedSw);
				expect(getStaticRouteCacheStats()).toMatchObject({ fileEntries: 0, fileBytes: 0 });

				const gz1 = await server.inject({
					method: 'GET',
					url: `/${securityToken}/sw.js`,
					headers: { 'accept-encoding': 'gzip' },
				});
				expect(gz1.statusCode).toBe(200);
				expect(gz1.headers['content-encoding']).toBe('gzip');
				expect(gunzipSync(gz1.rawPayload).toString('utf8')).toBe(oversizedSw);
				expect(getStaticRouteCacheStats()).toMatchObject({ fileEntries: 0, fileBytes: 0 });

				const br2 = await server.inject({
					method: 'GET',
					url: `/${securityToken}/sw.js`,
					headers: { 'accept-encoding': 'br' },
				});
				expect(br2.statusCode).toBe(200);
				expect(br2.headers['content-encoding']).toBe('br');
				expect(getStaticRouteCacheStats()).toMatchObject({ fileEntries: 0, fileBytes: 0 });
			} finally {
				await server?.close();
				clearStaticRouteCaches();
				rmSync(tempRoot, { recursive: true, force: true });
			}
		});
	});
});
