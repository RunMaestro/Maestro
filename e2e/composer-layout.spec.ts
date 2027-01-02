import { expect, test, type Locator, type Page } from '@playwright/test';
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

async function openFixture(page: Page, width: number, height: number, crew = false) {
	await page.setViewportSize({ width, height });
	const fixtureUrl = crew ? `${url}?crew` : url;
	await page.route(fixtureUrl, async (route) => {
		const body = await server.transformIndexHtml(
			new URL(url).pathname,
			`<!doctype html>
			<html${crew ? ' data-runtime="web-desktop"' : ''}>
			<meta name="viewport" content="width=device-width, initial-scale=1">
			<link rel="stylesheet" href="/src/renderer/index.css">
			<div id="root"></div>
			<script type="module" src="./composer-layout.tsx"></script>`
		);
		await route.fulfill({ contentType: 'text/html', body });
	});
	await page.goto(fixtureUrl);
}

test('OpenCode model and effort leave room for Send in a narrow desktop pane', async ({ page }) => {
	await openFixture(page, 1280, 800);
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
	await openFixture(page, 1280, 800, true);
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
		await openFixture(page, 1280, 800, true);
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
