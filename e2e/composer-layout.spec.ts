import { expect, test, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

let server: ViteDevServer;

// Use Chromium's layout engine with the real React composer and Tailwind CSS,
// without launching Electron or starting a provider.
test.beforeAll(async () => {
	server = await createServer({
		configFile: false,
		optimizeDeps: {
			entries: ['e2e/fixtures/composer-layout.tsx', 'e2e/fixtures/inline-wizard-layout.tsx'],
		},
		server: { host: '127.0.0.1', port: 0, hmr: false },
	});
	await server.listen();
});

test.afterAll(async () => {
	await server?.close();
});

async function openFixture(page: Page, fixture: string, phone = false) {
	const url = new URL(`/e2e/fixtures/${fixture}.html`, server.resolvedUrls!.local[0]).href;
	await page.route(url, async (route) => {
		const body = await server.transformIndexHtml(
			new URL(url).pathname,
			`<!doctype html>
			<html ${phone ? 'data-runtime="web-desktop" data-bp="xs"' : ''}>
			<link rel="stylesheet" href="/src/renderer/index.css">
			<div id="root"></div>
			<script type="module" src="./${fixture}.tsx"></script>`
		);
		await route.fulfill({ contentType: 'text/html', body });
	});
	await page.goto(url);
}

test('OpenCode model and effort leave room for Send in a narrow desktop pane', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	await openFixture(page, 'composer-layout');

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

for (const phone of [false, true]) {
	test(`Inline Wizard can send with the mouse on ${phone ? 'a phone' : 'a narrow desktop pane'}`, async ({
		page,
	}, testInfo) => {
		await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1280, height: 800 });
		await openFixture(page, 'inline-wizard-layout', phone);
		const wizard = page.getByRole('main');
		const input = wizard.getByPlaceholder('Tell the wizard about your project...');
		const mode = wizard.getByTitle(/^Toggle Mode/);
		const send = wizard.getByTitle('Send message');
		const confidence = wizard.getByTitle(/^Project Understanding Confidence:/);
		const screenshot = async (state: string) => {
			if (!process.env.MAESTRO_WIZARD_SCREENSHOTS) return;
			await wizard.screenshot({
				path: testInfo.outputPath(`wizard-${phone ? 'phone' : 'desktop'}-${state}.png`),
				animations: 'disabled',
			});
		};

		await expect(wizard.getByTestId('wizard-conversation-empty')).toBeVisible();
		await expect(confidence).toContainText('0%');
		await screenshot('empty');
		const prompt = 'What does this project do?';
		await input.fill(prompt);
		await screenshot('draft');
		await send.click({ timeout: 2000 });
		await expect(input).toHaveValue('');
		await expect(wizard.getByText(prompt, { exact: true })).toBeVisible();
		await screenshot('working');

		await wizard.getByRole('button', { name: 'Stop this turn' }).click();
		await expect(wizard.getByTestId('wizard-error-display')).toBeVisible();
		await expect(confidence).toContainText('20%');
		const gauge = (await confidence.boundingBox())!;
		for (const button of [mode, send]) {
			const bounds = (await button.boundingBox())!;
			expect(gauge.x + gauge.width).toBeLessThan(bounds.x);
			if (phone) {
				expect(bounds.width).toBeGreaterThanOrEqual(44);
				expect(bounds.height).toBeGreaterThanOrEqual(44);
			}
			await button.click({ trial: true });
		}
		await screenshot('error');
	});
}
