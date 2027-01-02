import path from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { isolatedLaunchEnv } from './fixtures/isolation';

let server: ViteDevServer;
let fixtureUrl: string;

test.beforeAll(async () => {
	server = await createServer({
		configFile: false,
		plugins: [react()],
		optimizeDeps: { entries: ['e2e/fixtures/crew-hq.html'] },
		server: { host: '127.0.0.1', port: 0, hmr: false },
	});
	await server.listen();
	fixtureUrl = new URL('/e2e/fixtures/crew-hq.html', server.resolvedUrls!.local[0]).href;
});

test.afterAll(async () => {
	await server?.close();
});

for (const viewport of [
	{ name: 'desktop', width: 1384, height: 861 },
	{ name: 'phone', width: 390, height: 844 },
]) {
	// eslint-disable-next-line no-empty-pattern
	test(`keeps Crew HQ tabs and header actions visible and clickable on ${viewport.name}`, async ({}, testInfo) => {
		const app = await electron.launch({
			args: [path.join(__dirname, 'fixtures/crew-hq.mjs')],
			env: {
				...process.env,
				...isolatedLaunchEnv(testInfo.outputPath('profile')),
				CREW_HQ_FIXTURE_URL: fixtureUrl,
			},
		});
		try {
			const page = await app.firstWindow();
			await page.setViewportSize({ width: viewport.width, height: viewport.height });
			const modal = page.getByTestId('crew-hq-modal');
			const card = modal.locator('[data-modal-resize-key="crew-hq"]');
			const close = modal.getByTestId('crew-modal-esc');
			const tabs = modal.getByRole('navigation', { name: 'Crew sections' });
			const title = modal.getByRole('heading', { name: 'Crew HQ', exact: true });
			const popOut = modal.getByRole('button', { name: 'Pop Crew HQ out' });
			const refresh = modal.getByRole('button', { name: 'Refresh Crew telemetry' });
			const capture = (state: string) =>
				page.screenshot({
					animations: 'disabled',
					path: testInfo.outputPath(`${viewport.name}-${state}.png`),
				});

			for (const state of ['error', 'empty', 'active', 'loading']) {
				await page.goto(`${fixtureUrl}?state=${state}`);
				await expect(title).toBeVisible();
				await page.evaluate(() => document.fonts.ready.then(() => undefined));
				const cardBox = (await card.boundingBox())!;
				const headingBox = (await title.boundingBox())!;
				const tabsBox = (await tabs.boundingBox())!;
				expect(
					headingBox.y + headingBox.height <= tabsBox.y ||
						headingBox.x + headingBox.width <= tabsBox.x,
					'Crew sections must start after the title without overlap'
				).toBe(true);

				const controls = [
					refresh,
					popOut,
					close,
					modal.getByTestId('crew-posture-compact-trigger'),
					modal.getByRole('button', { name: 'Standup' }),
					modal.getByRole('button', { name: 'Yearbook' }),
					...(await modal.getByRole('button', { name: 'Show Setup' }).all()),
					...(await modal
						.getByRole('radiogroup', { name: 'Workspace scope' })
						.getByRole('radio')
						.all()),
					...(await tabs.getByRole('radio').all()),
				];
				for (const button of controls) {
					const box = (await button.boundingBox())!;
					const minWidth = viewport.name === 'phone' ? 44 : 18;
					expect(box.width).toBeGreaterThanOrEqual(minWidth);
					if (viewport.name === 'phone') expect(box.height).toBeGreaterThanOrEqual(44);
					expect(box.x).toBeGreaterThanOrEqual(cardBox.x);
					expect(box.x + box.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
					const hit = await button.evaluate((element) => {
						const { x, y, width, height } = element.getBoundingClientRect();
						return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
					});
					expect(hit, `${await button.getAttribute('data-testid')} is covered or clipped`).toBe(
						true
					);
				}

				if (state === 'loading') await expect(refresh).toBeDisabled();
				else await refresh.click({ trial: true });
				await capture(state);

				if (state === 'error') {
					await expect(modal.getByRole('button', { name: 'Show Setup' })).toBeVisible();
					const posture = modal.getByTestId('crew-posture-compact-trigger');
					await posture.click();
					const popover = modal.getByTestId('crew-posture-compact-popover');
					await expect(popover).toBeVisible();
					const menuBox = (await popover.boundingBox())!;
					expect(menuBox.x).toBeGreaterThanOrEqual(cardBox.x);
					expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
					await capture('posture');
					await posture.click();
					if (viewport.name === 'desktop') {
						// Narrow the desktop viewport so the toolbar wraps the posture trigger onto the start of a new row.
						await page.setViewportSize({ width: 920, height: viewport.height });
						const narrowCardBox = (await card.boundingBox())!;
						await posture.click();
						await expect(popover).toBeVisible();
						const narrowMenuBox = (await popover.boundingBox())!;
						expect(narrowMenuBox.x).toBeGreaterThanOrEqual(narrowCardBox.x);
						expect(narrowMenuBox.x + narrowMenuBox.width).toBeLessThanOrEqual(
							narrowCardBox.x + narrowCardBox.width
						);
						await posture.click();
						await page.setViewportSize({ width: viewport.width, height: viewport.height });
					}
					await popOut.click();
					const dock = modal.getByRole('button', { name: 'Dock Crew HQ' });
					await expect(dock).toBeVisible();
					const floatingBox = (await card.boundingBox())!;
					expect(floatingBox.x + floatingBox.width).toBeLessThanOrEqual(viewport.width);
					expect(floatingBox.y + floatingBox.height).toBeLessThanOrEqual(viewport.height);
					await close.click({ trial: true });
					await capture('floating');
					await dock.click();
					await expect(popOut).toBeVisible();
				}
			}
		} finally {
			await app.close();
		}
	});
}
