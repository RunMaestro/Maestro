import { expect, test } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';

let server: ViteDevServer;
let url: URL;

test.use({ headless: true });

test.beforeAll(async () => {
	server = await createServer({
		configFile: false,
		plugins: [react()],
		optimizeDeps: { entries: ['e2e/fixtures/pianola-layout.html'] },
		server: { host: '127.0.0.1', port: 0, hmr: false },
	});
	await server.listen();
	url = new URL('/e2e/fixtures/pianola-layout.html', server.resolvedUrls!.local[0]);
});

test.afterAll(async () => {
	await server?.close();
});

for (const { name, width, height, narrow } of [
	{ name: 'narrow desktop pane', width: 1280, height: 800, narrow: true },
	{ name: 'phone', width: 390, height: 844, narrow: false },
	{ name: 'wide desktop pane', width: 1280, height: 800, narrow: false },
]) {
	test(`keeps Pianola tabs readable and reachable in the ${name}`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width, height });
		const target = new URL(url);
		if (narrow) target.searchParams.set('narrow', '');
		const tabs = page.getByRole('tablist', { name: 'Pianola' });
		const panel = page.getByRole('tabpanel');
		const programs = tabs.getByRole('tab', { name: 'Programs' });
		for (const [state, content] of [
			['active', 'Memory active'],
			['default', 'Review the release checklist'],
			['empty', /^No agents are open yet/],
			['loading', 'Loading'],
			['error', /^Memory could not be opened/],
		] as const) {
			target.searchParams.set('state', state);
			await page.goto(target.href);
			await expect(panel.getByText(content, { exact: true }).first()).toBeVisible();
			await expect(tabs.getByRole('tab')).toHaveCount(state === 'empty' ? 4 : 5);
			await page.evaluate(() => document.fonts.ready.then(() => undefined));
			if (process.env.PIANOLA_LAYOUT_SCREENSHOTS) {
				await page.locator('main').screenshot({ path: testInfo.outputPath(`${state}.png`) });
			}

			// Playwright visibility alone is also true for buttons outside a hidden scrollport.
			const clipped = await tabs.getByRole('tab').evaluateAll((buttons) =>
				buttons.flatMap((button) => {
					const strip = button.parentElement!.getBoundingClientRect();
					const { left, top, right, width, height } = button.getBoundingClientRect();
					const hit = document.elementFromPoint(left + width / 2, top + height / 2);
					return left >= strip.left && right <= strip.right && button.contains(hit)
						? []
						: [button.textContent];
				})
			);
			expect(clipped, `clipped tabs in ${state} state`).toEqual([]);

			if (state === 'active') {
				await programs.click();
				await expect(panel.getByText('Release checklist', { exact: true })).toBeVisible();
				await programs.press('ArrowLeft');
				const memory = tabs.getByRole('tab', { name: 'Memory', selected: true });
				await expect(memory).toBeFocused();
				await memory.press('ArrowRight');
				await expect(programs).toBeFocused();
				await expect(panel.getByText('Release checklist', { exact: true })).toBeVisible();
			}
		}
	});
}
