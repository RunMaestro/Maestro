import { expect, test } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

let server: ViteDevServer;
let url: URL;

test.use({ headless: true });

test.beforeAll(async () => {
	server = await createServer({
		configFile: false,
		optimizeDeps: { entries: ['e2e/fixtures/browser-toolbar-layout.tsx'] },
		server: { host: '127.0.0.1', port: 0, hmr: false },
	});
	await server.listen();
	url = new URL('/e2e/fixtures/browser-toolbar-layout.html', server.resolvedUrls!.local[0]);
});

test.afterAll(async () => {
	await server?.close();
});

for (const { width, height, pane } of [
	{ width: 1280, height: 800, pane: 339 },
	{ width: 390, height: 844, pane: 390 },
]) {
	test(`the tunnel pill remains usable in a ${pane}px pane`, async ({ page }) => {
		await page.setViewportSize({ width, height });
		await page.route(`${url.href}*`, async (route) => {
			const body = await server.transformIndexHtml(
				url.pathname,
				`<!doctype html>
				<link rel="stylesheet" href="/src/renderer/index.css">
				<div id="root"></div>
				<script type="module" src="./browser-toolbar-layout.tsx"></script>`
			);
			await route.fulfill({ contentType: 'text/html', body });
		});
		await page.goto(`${url.href}?pane=${pane}`);

		const pill = page.getByTestId('browser-tab-machine');
		const address = page.getByRole('textbox', { name: 'Browser URL' });
		const presets = page.getByRole('radiogroup', { name: 'Viewport width' });
		await expect(pill).toHaveText('Staging Dev Box');
		await expect(address).toHaveValue('http://localhost:3000/');
		await expect(presets.getByRole('radio', { name: 'Fit' })).toBeChecked();

		const hitPoints = await pill.evaluate((element) => {
			const { x, y, width, height } = element.getBoundingClientRect();
			let hits = 0;
			for (let row = 1; row <= 5; row++) {
				for (let col = 1; col <= 5; col++) {
					const hit = document.elementFromPoint(x + (width * col) / 6, y + (height * row) / 6);
					if (element.contains(hit)) hits++;
				}
			}
			return hits;
		});
		expect(hitPoints).toBe(25);
		const labelFits = await pill.evaluate((element) => element.scrollWidth <= element.clientWidth);
		expect(labelFits).toBe(true);
		await address.click();
		await expect(address).toBeFocused();
		const phone = presets.getByRole('radio', { name: 'Phone' });
		await phone.click();
		await expect(phone).toBeChecked();
	});
}
