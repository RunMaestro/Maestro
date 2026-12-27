import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import WebSocket, { WebSocketServer } from 'ws';
import { DevServerProxyRoutes } from '../../../main/web-server/routes/devServerProxyRoutes';
import { tokenlessPathHook } from '../../../main/web-server/tokenless';

describe('DevServerProxyRoutes', () => {
	let upstreamServer: http.Server;
	let upstreamWss: WebSocketServer;
	let upstreamPort: number;
	let lastUpstreamHostHeader: string | undefined;
	let lastUpstreamPostBody: string | undefined;

	let proxyServer: FastifyInstance;
	let proxyPort: number;
	const securityToken = 'master-security-token';
	const previewToken = 'dedicated-preview-token';

	beforeAll(async () => {
		upstreamServer = http.createServer((req, res) => {
			lastUpstreamHostHeader = req.headers.host;

			if (req.url === '/') {
				res.writeHead(200, {
					'Content-Type': 'text/html; charset=utf-8',
					'Set-Cookie': 'dev_session=123; Path=/; HttpOnly',
					'X-Frame-Options': 'DENY',
				});
				res.end(
					'<!doctype html><link href="/assets/app.css"><script type="module" src="/@vite/client"></script><h1>Upstream</h1>'
				);
				return;
			}

			if (req.url === '/assets/app.css') {
				res.writeHead(200, { 'Content-Type': 'text/css' });
				res.end('body { background: url(/img/bg.png); }');
				return;
			}

			if (req.url === '/@vite/client') {
				res.writeHead(200, { 'Content-Type': 'application/javascript' });
				res.end('import "/src/main.tsx";');
				return;
			}

			if (req.url === '/redirect') {
				res.writeHead(302, { Location: '/dashboard' });
				res.end();
				return;
			}

			if (req.url === '/echo' && req.method === 'POST') {
				const chunks: Buffer[] = [];
				req.on('data', (c: Buffer) => chunks.push(c));
				req.on('end', () => {
					lastUpstreamPostBody = Buffer.concat(chunks).toString('utf-8');
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ received: lastUpstreamPostBody }));
				});
				return;
			}

			res.writeHead(404);
			res.end('not found');
		});

		upstreamWss = new WebSocketServer({ server: upstreamServer });
		upstreamWss.on('connection', (ws) => {
			ws.on('message', (msg) => {
				ws.send(`echo:${msg.toString()}`);
			});
		});

		await new Promise<void>((resolve) => {
			upstreamServer.listen(0, '127.0.0.1', () => resolve());
		});
		const addr = upstreamServer.address();
		upstreamPort = addr && typeof addr === 'object' ? addr.port : 0;

		proxyServer = Fastify();
		proxyServer.addHook('onRequest', tokenlessPathHook([`/${securityToken}`, `/${previewToken}`]));
		await proxyServer.register(websocket);

		const routes = new DevServerProxyRoutes(previewToken, (serverId) =>
			serverId === 'srv-ok' ? { host: '127.0.0.1', port: upstreamPort } : null
		);
		routes.registerRoutes(proxyServer);

		await proxyServer.listen({ port: 0, host: '127.0.0.1' });
		const pAddr = proxyServer.server.address();
		proxyPort = pAddr && typeof pAddr === 'object' ? pAddr.port : 0;
	});

	afterAll(async () => {
		await proxyServer.close();
		upstreamWss.close();
		await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
	});

	it('redirects bare /<previewToken>/p/:id to trailing slash', async () => {
		const res = await fetch(`http://127.0.0.1:${proxyPort}/${previewToken}/p/srv-ok`, {
			redirect: 'manual',
		});
		expect(res.status).toBe(302);
		expect(res.headers.get('location')).toBe(`/${previewToken}/p/srv-ok/`);
	});

	it('rewrites HTML, CSS, JS, cookies, redirects, and Host header for proxied requests', async () => {
		const htmlRes = await fetch(`http://127.0.0.1:${proxyPort}/${previewToken}/p/srv-ok/`);
		expect(htmlRes.status).toBe(200);
		expect(lastUpstreamHostHeader).toBe(`127.0.0.1:${upstreamPort}`);
		expect(htmlRes.headers.get('x-frame-options')).toBeNull();
		expect(htmlRes.headers.get('set-cookie')).toContain(`Path=/${previewToken}/p/srv-ok/`);

		const html = await htmlRes.text();
		expect(html).toContain(`href="/${previewToken}/p/srv-ok/assets/app.css"`);
		expect(html).toContain(`src="/${previewToken}/p/srv-ok/@vite/client"`);

		const cssRes = await fetch(
			`http://127.0.0.1:${proxyPort}/${previewToken}/p/srv-ok/assets/app.css`
		);
		expect(await cssRes.text()).toBe(
			`body { background: url(/${previewToken}/p/srv-ok/img/bg.png); }`
		);

		const jsRes = await fetch(
			`http://127.0.0.1:${proxyPort}/${previewToken}/p/srv-ok/@vite/client`
		);
		expect(await jsRes.text()).toBe(`import "/${previewToken}/p/srv-ok/src/main.tsx";`);

		const redirRes = await fetch(
			`http://127.0.0.1:${proxyPort}/${previewToken}/p/srv-ok/redirect`,
			{ redirect: 'manual' }
		);
		expect(redirRes.status).toBe(302);
		expect(redirRes.headers.get('location')).toBe(`/${previewToken}/p/srv-ok/dashboard`);
	});

	it('forwards POST request bodies intact', async () => {
		const payload = JSON.stringify({ hello: 'tunnel' });
		const res = await fetch(`http://127.0.0.1:${proxyPort}/${previewToken}/p/srv-ok/echo`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: payload,
		});
		expect(res.status).toBe(200);
		expect(lastUpstreamPostBody).toBe(payload);
		expect(await res.json()).toEqual({ received: payload });
	});

	it('proxies WebSocket connections (HMR) bidirectionally', async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/${previewToken}/p/srv-ok/hmr`);
		const reply = await new Promise<string>((resolve, reject) => {
			ws.once('open', () => ws.send('ping-hmr'));
			ws.once('message', (data) => resolve(data.toString()));
			ws.once('error', reject);
		});
		ws.close();
		expect(reply).toBe('echo:ping-hmr');
	});

	it('returns 404 for unknown serverIds and rejects invalid preview tokens', async () => {
		const unknownRes = await fetch(`http://127.0.0.1:${proxyPort}/${previewToken}/p/srv-missing/`);
		expect(unknownRes.status).toBe(404);

		const badTokenRes = await fetch(`http://127.0.0.1:${proxyPort}/wrong-token/p/srv-ok/`, {
			redirect: 'manual',
		});
		expect(badTokenRes.status).toBe(302);
		expect(badTokenRes.headers.get('location')).toBe('https://runmaestro.ai');
	});
});
