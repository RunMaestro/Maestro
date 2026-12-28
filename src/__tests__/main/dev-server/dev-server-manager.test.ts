import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { DevServerManager } from '../../../main/dev-server/dev-server-manager';
import { resolveStaticFilePath } from '../../../main/dev-server/static-server';

describe('DevServerManager', () => {
	let manager: DevServerManager;
	let tempDir: string;

	beforeEach(() => {
		manager = new DevServerManager();
		manager.setUrlContextProvider(() => ({
			previewToken: 'prevtok',
			lanBaseUrl: 'http://192.168.1.50:9999',
			tunnelBaseUrl: 'https://demo.trycloudflare.com',
			excludedPorts: new Set([9999, 17173]),
		}));
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-dev-mgr-'));
	});

	afterEach(async () => {
		await manager.stopAll();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it('rejects path traversal in resolveStaticFilePath', () => {
		expect(resolveStaticFilePath(tempDir, '/index.html')).toBe(path.join(tempDir, 'index.html'));
		expect(resolveStaticFilePath(tempDir, '/../etc/passwd')).toBeNull();
		expect(resolveStaticFilePath(tempDir, '/%2e%2e/secret')).toBeNull();
		expect(resolveStaticFilePath(tempDir, '/bad\0null')).toBeNull();
	});

	it('auto-detects and starts a built-in static server for an index.html workspace', async () => {
		fs.writeFileSync(path.join(tempDir, 'index.html'), '<!doctype html><h1>Static OK</h1>');

		const result = await manager.start({ cwd: tempDir, sessionId: 'sess-1', sessionName: 'Web' });
		expect(result.success).toBe(true);
		expect(result.server).toBeDefined();
		expect(result.server?.framework).toBe('static');
		expect(result.server?.status).toBe('running');
		expect(result.server?.port).toBeGreaterThan(0);
		expect(result.server?.lanUrl).toBe(`http://192.168.1.50:9999/prevtok/p/${result.server!.id}/`);
		expect(result.server?.tunnelUrl).toBe(
			`https://demo.trycloudflare.com/prevtok/p/${result.server!.id}/`
		);

		// Confirm the built-in static server actually serves index.html over loopback
		const body = await new Promise<string>((resolve, reject) => {
			http
				.get(result.server!.localUrl!, (res) => {
					let data = '';
					res.on('data', (c) => (data += c));
					res.on('end', () => resolve(data));
				})
				.on('error', reject);
		});
		expect(body).toContain('Static OK');
	});

	it('spawns a managed process, learns its listening port from stdout, and cleans it up on stop', async () => {
		const script = [
			'const http = require("http");',
			'const s = http.createServer((req, res) => { res.end("managed-ok"); });',
			's.listen(0, "127.0.0.1", () => { console.log("Local: http://localhost:" + s.address().port + "/"); });',
		].join(' ');

		const result = await manager.start({
			cwd: tempDir,
			command: `node -e ${JSON.stringify(script)}`,
			label: 'Test Node Server',
			readyTimeoutMs: 5000,
		});

		expect(result.success).toBe(true);
		expect(result.server?.status).toBe('running');
		expect(result.server?.port).toBeGreaterThan(0);
		expect(result.server?.pid).toBeGreaterThan(0);

		const stopRes = await manager.stop(result.server!.id);
		expect(stopRes.success).toBe(true);
		expect(manager.list()).toHaveLength(0);
	});

	it('refuses to expose Maestro internal ports', async () => {
		const res = await manager.exposePort({ port: 9999 });
		expect(res.success).toBe(false);
		expect(res.error).toMatch(/Maestro/i);
	});

	it('auto-registers reachable localhost URLs observed in process output', async () => {
		manager.setPortProbeForTests(async (port) => port === 4567);

		manager.observeProcessOutput(
			'sess-1',
			'App ready at http://localhost:4567/ and http://localhost:9998/'
		);
		// Allow async probe microtasks to settle
		await new Promise((r) => setTimeout(r, 20));

		const servers = manager.list();
		expect(servers).toHaveLength(1);
		expect(servers[0].port).toBe(4567);
		expect(servers[0].kind).toBe('detected');
		expect(servers[0].tunnelUrl).toBe(`https://demo.trycloudflare.com/prevtok/p/${servers[0].id}/`);
	});

	it('resolves a loopback Browser Tab URL into a proxied preview path', async () => {
		manager.setPortProbeForTests(async (port) => port === 5173);

		const resolved = await manager.resolveLoopbackUrl('http://localhost:5173/settings?tab=ui', {
			sessionId: 'sess-2',
		});
		expect(resolved.success).toBe(true);
		expect(resolved.port).toBe(5173);
		expect(resolved.proxyPath).toBe(`/prevtok/p/${resolved.serverId}/settings?tab=ui`);
		expect(resolved.tunnelUrl).toBe(
			`https://demo.trycloudflare.com/prevtok/p/${resolved.serverId}/settings?tab=ui`
		);
	});

	it('auto-starts a detected dev server on clean AI turn exit after web preview output', async () => {
		fs.writeFileSync(path.join(tempDir, 'index.html'), '<!doctype html><h1>Auto Started</h1>');

		manager.observeProcessOutput(
			'sess-auto',
			'Created index.html. Open in your browser to preview the page.',
			'Web App',
			tempDir
		);

		const started = await manager.handleSessionTurnExit('sess-auto', 0);
		expect(started).toBe(true);
		const servers = manager.list();
		expect(servers).toHaveLength(1);
		expect(servers[0].framework).toBe('static');
		expect(servers[0].status).toBe('running');
		expect(servers[0].tunnelUrl).toBe(`https://demo.trycloudflare.com/prevtok/p/${servers[0].id}/`);

		// Respect explicit user stop: subsequent turns do not auto-restart it.
		await manager.stop(servers[0].id);
		manager.observeProcessOutput('sess-auto', 'Updated index.html preview.', 'Web App', tempDir);
		const restarted = await manager.handleSessionTurnExit('sess-auto', 0);
		expect(restarted).toBe(false);
		expect(manager.list()).toHaveLength(0);
	});

	it('does not auto-start a dev server when AI turn has no web/dev-server signal', async () => {
		fs.writeFileSync(path.join(tempDir, 'index.html'), '<!doctype html><h1>Quiet</h1>');

		manager.observeProcessOutput(
			'sess-quiet',
			'Created a test PR with the auto-ship release label.',
			'PR Agent',
			tempDir
		);

		const started = await manager.handleSessionTurnExit('sess-quiet', 0);
		expect(started).toBe(false);
		expect(manager.list()).toHaveLength(0);
	});
});
