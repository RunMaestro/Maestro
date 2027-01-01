import { expect, test } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

let server: ViteDevServer;
let url: string;

// Use Chromium's layout engine with the real React composer and Tailwind CSS,
// without launching Electron or starting a provider.
test.beforeAll(async () => {
	server = await createServer({
		configFile: false,
		optimizeDeps: { entries: ['e2e/fixtures/composer-layout.tsx'] },
		server: { host: '127.0.0.1', port: 0, hmr: false },
	});
	await server.listen();
	url = new URL('/e2e/fixtures/composer-layout.html', server.resolvedUrls!.local[0]).href;
});

test.afterAll(async () => {
	await server?.close();
});

test('OpenCode model and effort leave room for Send in a narrow desktop pane', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.route(url, async (route) => {
		const body = await server.transformIndexHtml(
			new URL(url).pathname,
			`<!doctype html>
			<link rel="stylesheet" href="/src/renderer/index.css">
			<div id="root"></div>
			<script type="module" src="./composer-layout.tsx"></script>`
		);
		await route.fulfill({ contentType: 'text/html', body });
	});
	await page.goto(url);

	const model = page.locator('[data-tour="model-selector"] button');
	const effort = page.locator('[data-tour="effort-selector"] button');
	const send = page.getByTitle('Send message');
	await expect(model).toHaveText('fable');
	await model.click();
	await page.getByText('opencode/crux-alpha-free', { exact: true }).click();
	await expect(model).toHaveText('opencode/crux-alpha-free');
	await expect(effort).toHaveText('high');

	const modelBounds = (await model.boundingBox())!;
	const effortBounds = (await effort.boundingBox())!;
	const sendBounds = (await send.boundingBox())!;
	expect(modelBounds.x + modelBounds.width).toBeLessThanOrEqual(effortBounds.x);
	expect(effortBounds.x + effortBounds.width).toBeLessThan(sendBounds.x);
	await send.click();
	await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('');
});
