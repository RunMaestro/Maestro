import { expect, test, type Locator, type Page } from '@playwright/test';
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

async function openFixture(
	page: Page,
	fixture: string,
	options: { width: number; height: number; crew?: boolean; phone?: boolean }
) {
	await page.setViewportSize({ width: options.width, height: options.height });
	const baseUrl = new URL(`/e2e/fixtures/${fixture}.html`, server.resolvedUrls!.local[0]).href;
	const fixtureUrl = options.crew ? `${baseUrl}?crew` : baseUrl;
	const htmlAttrs = options.phone
		? ' data-runtime="web-desktop" data-bp="xs"'
		: options.crew
			? ' data-runtime="web-desktop"'
			: '';
	await page.route(fixtureUrl, async (route) => {
		const body = await server.transformIndexHtml(
			new URL(baseUrl).pathname,
			`<!doctype html>
			<html${htmlAttrs}>
			<meta name="viewport" content="width=device-width, initial-scale=1">
			<link rel="stylesheet" href="/src/renderer/index.css">
			<div id="root"></div>
			<script type="module" src="./${fixture}.tsx"></script>`
		);
		await route.fulfill({ contentType: 'text/html', body });
	});
	await page.goto(fixtureUrl);
}

test('OpenCode model and effort leave room for Send in a narrow desktop pane', async ({ page }) => {
	await openFixture(page, 'composer-layout', { width: 1280, height: 800 });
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
		await openFixture(page, 'inline-wizard-layout', {
			width: phone ? 390 : 1280,
			height: phone ? 844 : 800,
			phone,
		});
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

async function expectLineupContained(popover: Locator) {
	await expect(popover.getByText('Lineup (4/8)', { exact: true })).toBeVisible();
	const box = (await popover.boundingBox())!;
	for (const control of ['Power User', 'Remove']) {
		const button = popover.getByRole('button', { name: control, exact: true });
		const bounds = (await button.boundingBox())!;
		expect(bounds.x + bounds.width, control).toBeLessThan(box.x + box.width);
	}
	const note = popover.getByText(/^Estimated Relative Weight compares/);
	const textEdges = await note.evaluate((element) => {
		const range = document.createRange();
		range.selectNodeContents(element);
		const { left, right } = range.getBoundingClientRect();
		return { left, right };
	});
	expect(textEdges.left).toBeGreaterThan(box.x);
	expect(textEdges.right).toBeLessThan(box.x + box.width);

	await popover.getByRole('button', { name: 'Remove', exact: true }).click();
	await expect(popover.getByText('Lineup (4/8)', { exact: true })).toHaveCount(0);
}

test('Crew toolbar presets are fully exposed beside a wide Left Bar', async ({ page }) => {
	await openFixture(page, 'composer-layout', { width: 1280, height: 800, crew: true });
	const pill = page.getByTestId('crew-draft-pill-toolbar');
	await pill.click();
	const popover = page.getByTestId('crew-draft-popover-toolbar');
	await expect(popover).toBeVisible();
	await page.keyboard.press('Tab');
	await expect(popover.getByRole('button', { name: 'Off', exact: true })).toBeFocused();
	const coveredPoints = await popover.evaluate((element) => {
		const { left, top, width, height } = element.getBoundingClientRect();
		return [0.05, 0.25, 0.5, 0.75, 0.95].flatMap((x) =>
			[0.05, 0.25, 0.5, 0.75, 0.95].flatMap((y) => {
				const target = document.elementFromPoint(left + width * x, top + height * y);
				return element.contains(target) ? [] : [[x, y]];
			})
		);
	});
	expect(coveredPoints).toEqual([]);
	await popover.getByRole('button', { name: 'Auto', exact: true }).click();
	await expect(popover.getByText('Auto Squad Selection')).toBeVisible();
	await popover.getByRole('button', { name: 'Ops (4)', exact: true }).click();
	await expectLineupContained(popover);
	await page.getByText('Projects', { exact: true }).click();
	await expect(popover).toBeHidden();
});

for (const viewport of [
	{ width: 1280, height: 800 },
	{ width: 390, height: 844 },
]) {
	test(`Prompt Composer contains the Crew lineup and weight note at ${viewport.width}px`, async ({
		page,
	}) => {
		await openFixture(page, 'composer-layout', { width: 1280, height: 800, crew: true });
		await page.getByTitle(/^Open Prompt Composer/).click();
		await page.setViewportSize(viewport);
		const prompt = page.getByRole('dialog', { name: 'Prompt Composer', exact: true });
		await prompt.getByTestId('crew-draft-pill-prompt-modal').click();
		const popover = page.getByTestId('crew-draft-popover-prompt-modal');
		await popover.getByRole('button', { name: 'Ops (4)', exact: true }).click();
		const box = (await popover.boundingBox())!;
		expect(box.x).toBeGreaterThanOrEqual(0);
		expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
		await expectLineupContained(popover);
		await page.keyboard.press('Escape');
		await expect(popover).toBeHidden();
		await expect(prompt).toBeVisible();
	});
}
