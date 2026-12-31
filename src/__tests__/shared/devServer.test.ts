import { describe, it, expect } from 'vitest';
import {
	buildDevServerExternalUrl,
	buildDevServerProxyPath,
	buildDevServerStableFragment,
	buildDevServerStableUrl,
	extractLoopbackUrls,
	extractPreviewServerIdFromReferer,
	parseDevServerStableAliasPath,
	parseLoopbackTarget,
	rewriteCssForProxyPrefix,
	rewriteHtmlForProxyPrefix,
	rewriteJsForProxyPrefix,
	rewriteProxyLocationHeader,
	rewriteProxySetCookieHeader,
} from '../../shared/devServer';

describe('shared/devServer', () => {
	describe('parseLoopbackTarget', () => {
		it('parses standard loopback URLs with paths and query strings', () => {
			expect(parseLoopbackTarget('http://localhost:5173/dashboard?tab=1#top')).toEqual({
				port: 5173,
				path: '/dashboard?tab=1#top',
				protocol: 'http:',
			});
			expect(parseLoopbackTarget('http://127.0.0.1:3000')).toEqual({
				port: 3000,
				path: '/',
				protocol: 'http:',
			});
			expect(parseLoopbackTarget('http://0.0.0.0:8000/api')).toEqual({
				port: 8000,
				path: '/api',
				protocol: 'http:',
			});
			expect(parseLoopbackTarget('http://[::1]:4321/')).toEqual({
				port: 4321,
				path: '/',
				protocol: 'http:',
			});
			expect(parseLoopbackTarget('localhost:3000/hello')).toEqual({
				port: 3000,
				path: '/hello',
				protocol: 'http:',
			});
			expect(parseLoopbackTarget('https://app.local.corva.ai:8089/')).toEqual({
				port: 8089,
				path: '/',
				protocol: 'https:',
				hostname: 'app.local.corva.ai',
			});
			expect(parseLoopbackTarget('http://api.localhost:4000/v1')).toEqual({
				port: 4000,
				path: '/v1',
				protocol: 'http:',
				hostname: 'api.localhost',
			});
		});

		it('rejects non-loopback hosts, missing ports, and non-http schemes', () => {
			expect(parseLoopbackTarget('https://example.com:3000')).toBeNull();
			expect(parseLoopbackTarget('http://localhost/no-port')).toBeNull();
			expect(parseLoopbackTarget('file:///tmp/index.html')).toBeNull();
			expect(parseLoopbackTarget('javascript:alert(1)')).toBeNull();
			expect(parseLoopbackTarget('')).toBeNull();
		});
	});

	describe('extractLoopbackUrls', () => {
		it('extracts Vite, Next.js, and Python server banners after stripping ANSI', () => {
			const viteOutput = '\x1b[32m  ➜  Local:   http://localhost:5173/\x1b[0m\n';
			expect(extractLoopbackUrls(viteOutput)).toEqual([
				{
					port: 5173,
					path: '/',
					protocol: 'http:',
					url: 'http://127.0.0.1:5173/',
				},
			]);

			const pythonBanner = 'Serving HTTP on 0.0.0.0 port 8080 (http://0.0.0.0:8080/) ...';
			expect(extractLoopbackUrls(pythonBanner)).toHaveLength(1);
			expect(extractLoopbackUrls(pythonBanner)[0].port).toBe(8080);

			const bannerWithoutScheme = 'ready - started server on 0.0.0.0:3001';
			expect(extractLoopbackUrls(bannerWithoutScheme)[0]?.port).toBe(3001);
		});

		it('respects excludePorts and deduplicates repeated ports', () => {
			const output =
				'Local: http://localhost:17173/ and http://localhost:5173/ and http://127.0.0.1:5173/';
			const excluded = new Set([17173]);
			const found = extractLoopbackUrls(output, excluded);
			expect(found.map((f) => f.port)).toEqual([5173]);
		});

		it('extracts HTTPS local dev host banners like app.local.corva.ai with protocol and hostname', () => {
			const viteHttpsBanner = '\x1b[32m  ➜  Local:   https://app.local.corva.ai:8095/\x1b[0m\n';
			expect(extractLoopbackUrls(viteHttpsBanner)).toEqual([
				{
					port: 8095,
					path: '/',
					protocol: 'https:',
					hostname: 'app.local.corva.ai',
					url: 'https://app.local.corva.ai:8095/',
				},
			]);
		});
	});

	describe('URL builders', () => {
		it('builds proxy paths and external URLs cleanly', () => {
			expect(buildDevServerProxyPath('tok123', 'srv-abcd')).toBe('/tok123/p/srv-abcd/');
			expect(buildDevServerProxyPath('tok123', 'srv-abcd', '/api/v1?x=1')).toBe(
				'/tok123/p/srv-abcd/api/v1?x=1'
			);
			expect(
				buildDevServerExternalUrl(
					'https://cool-app.trycloudflare.com/master-token',
					'tok123',
					'srv-abcd',
					'/app'
				)
			).toBe('https://cool-app.trycloudflare.com/tok123/p/srv-abcd/app');
			expect(buildDevServerExternalUrl('not-a-url', 'tok123', 'srv-abcd')).toBeNull();
			expect(buildDevServerStableFragment('tok123abc', 'srv-1234abcd')).toBe(
				'p-tok123abc-srv-1234abcd'
			);
			expect(
				buildDevServerStableUrl(
					'https://runmaestro.ai',
					'my-slug-1234',
					'tok123abc',
					'srv-1234abcd'
				)
			).toBe('https://runmaestro.ai/r/my-slug-1234#p-tok123abc-srv-1234abcd');
			expect(parseDevServerStableAliasPath('/p-tok123abc-srv-1234abcd', 'tok123abc')).toBe(
				'srv-1234abcd'
			);
			expect(parseDevServerStableAliasPath('/p-wrongtok-srv-1234abcd', 'tok123abc')).toBeNull();
			expect(parseDevServerStableAliasPath('/p-tok123abc-srv/bad', 'tok123abc')).toBeNull();
		});
	});

	describe('proxy rewriting', () => {
		const prefix = '/prevtok/p/srv-1';

		it('rewrites Location headers safely', () => {
			expect(rewriteProxyLocationHeader('/login', prefix, 3000)).toBe('/prevtok/p/srv-1/login');
			expect(rewriteProxyLocationHeader('http://localhost:3000/home?a=1', prefix, 3000)).toBe(
				'/prevtok/p/srv-1/home?a=1'
			);
			expect(rewriteProxyLocationHeader('//cdn.example.com/a.js', prefix, 3000)).toBe(
				'//cdn.example.com/a.js'
			);
			expect(rewriteProxyLocationHeader('https://external.example.com/', prefix, 3000)).toBe(
				'https://external.example.com/'
			);
			// Idempotent
			expect(rewriteProxyLocationHeader('/prevtok/p/srv-1/login', prefix, 3000)).toBe(
				'/prevtok/p/srv-1/login'
			);
		});

		it('scopes Set-Cookie paths to the preview prefix', () => {
			expect(rewriteProxySetCookieHeader('sid=abc; Path=/; HttpOnly', prefix)).toBe(
				'sid=abc; Path=/prevtok/p/srv-1/; HttpOnly'
			);
			expect(rewriteProxySetCookieHeader('sid=abc; HttpOnly', prefix)).toBe(
				'sid=abc; HttpOnly; Path=/prevtok/p/srv-1/'
			);
			expect(rewriteProxySetCookieHeader('sid=abc; Path=/api', prefix)).toBe(
				'sid=abc; Path=/prevtok/p/srv-1/api'
			);
		});

		it('rewrites HTML, CSS, and JS root-relative references without touching protocol-relative URLs', () => {
			const html =
				'<link href="/assets/app.css"><style>@font-face{src:url(\'/fonts/roboto.woff2\')}</style><script type="module" src="/@vite/client"></script><a href="//example.com/ok">ok</a><script type="module">import "/src/main.tsx";</script>';
			const rewrittenHtml = rewriteHtmlForProxyPrefix(html, prefix);
			expect(rewrittenHtml).toContain('href="/prevtok/p/srv-1/assets/app.css"');
			expect(rewrittenHtml).toContain("url('/prevtok/p/srv-1/fonts/roboto.woff2')");
			expect(rewrittenHtml).toContain('src="/prevtok/p/srv-1/@vite/client"');
			expect(rewrittenHtml).toContain('href="//example.com/ok"');
			expect(rewrittenHtml).toContain('import "/prevtok/p/srv-1/src/main.tsx"');
			// Idempotent on second pass
			expect(rewriteHtmlForProxyPrefix(rewrittenHtml, prefix)).toBe(rewrittenHtml);

			const fullDoc = '<!doctype html><html><head><title>App</title></head><body></body></html>';
			const rewrittenDoc = rewriteHtmlForProxyPrefix(fullDoc, prefix);
			expect(rewrittenDoc).toContain('data-maestro-preview-shim');
			expect(rewrittenDoc).toContain(JSON.stringify(prefix));
			expect(rewriteHtmlForProxyPrefix(rewrittenDoc, prefix)).toBe(rewrittenDoc);

			const css = 'body { background: url(/img/bg.png); mask: url("//cdn.example.com/m.svg"); }';
			expect(rewriteCssForProxyPrefix(css, prefix)).toBe(
				'body { background: url(/prevtok/p/srv-1/img/bg.png); mask: url("//cdn.example.com/m.svg"); }'
			);

			const js =
				'import React from "/node_modules/.vite/deps/react.js"; import("/chunk.js"); import(/* @vite-ignore */ "/src/App.jsx");';
			expect(rewriteJsForProxyPrefix(js, prefix)).toBe(
				'import React from "/prevtok/p/srv-1/node_modules/.vite/deps/react.js"; import("/prevtok/p/srv-1/chunk.js"); import(/* @vite-ignore */ "/prevtok/p/srv-1/src/App.jsx");'
			);
		});

		it('extracts preview serverId strictly from matching same-host preview Referer', () => {
			expect(
				extractPreviewServerIdFromReferer(
					'https://demo.trycloudflare.com/prevtok/p/srv-05e4fb0c/dashboards/well-info',
					'demo.trycloudflare.com',
					'prevtok'
				)
			).toBe('srv-05e4fb0c');
			expect(
				extractPreviewServerIdFromReferer(
					'https://evil.example.com/prevtok/p/srv-05e4fb0c/',
					'demo.trycloudflare.com',
					'prevtok'
				)
			).toBeNull();
			expect(
				extractPreviewServerIdFromReferer(
					'https://demo.trycloudflare.com/wrongtok/p/srv-05e4fb0c/',
					'demo.trycloudflare.com',
					'prevtok'
				)
			).toBeNull();
		});
	});
});
