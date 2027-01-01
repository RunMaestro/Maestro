import { expect, test } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

let server: ViteDevServer;
let url: URL;

// Real layout needs Chromium: jsdom cannot tell whether text is clipped by an ancestor.
test.use({ headless: true });

test.beforeAll(async () => {
	server = await createServer({
		configFile: false,
		optimizeDeps: { entries: ['e2e/fixtures/browser-tunnel-layout.html'] },
		server: { host: '127.0.0.1', port: 0, hmr: false },
	});
	await server.listen();
	url = new URL('/e2e/fixtures/browser-tunnel-layout.html', server.resolvedUrls!.local[0]);
});

test.afterAll(async () => {
	await server?.close();
});

test('shows the full machine name when the desktop address field has room', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto(url.href);
	const pill = page.getByTestId('browser-tab-machine');
	await expect(pill).toBeVisible();
	const { textRight, clipRight } = await pill.evaluate((element) => {
		const text = document.createRange();
		text.selectNodeContents(element);
		let clipRight = element.getBoundingClientRect().right;
		for (let parent = element.parentElement; parent; parent = parent.parentElement) {
			if (getComputedStyle(parent).overflowX === 'hidden') {
				clipRight = Math.min(clipRight, parent.getBoundingClientRect().right);
			}
		}
		return { textRight: text.getBoundingClientRect().right, clipRight };
	});
	expect(textRight).toBeLessThanOrEqual(clipRight);
	await expect(page.getByRole('textbox', { name: 'Browser URL' })).toHaveValue(
		'http://localhost:3000/'
	);
});

for (const { name, width, stream } of [
	{ name: 'a narrow desktop pane', width: 520, stream: false },
	{ name: 'the mobile web client', width: 390, stream: true },
]) {
	test(`ellipsizes a long name without crowding the URL in ${name}`, async ({ page }) => {
		const machine = 'Staging Development Machine for the East Coast Team';
		const target = new URL(url);
		target.searchParams.set('machine', machine);
		if (stream) target.searchParams.set('stream', '');
		await page.setViewportSize({ width, height: 844 });
		await page.goto(target.href);

		const pill = page.getByTestId('browser-tab-machine');
		await expect(pill).toHaveAttribute(
			'title',
			`This tab loads through ${machine}. localhost is ${machine}.`
		);
		await expect(pill).toHaveCSS('text-overflow', 'ellipsis');
		const { clipped, right } = await pill.evaluate((element) => ({
			clipped: element.scrollWidth > element.clientWidth,
			right: element.getBoundingClientRect().right,
		}));
		expect(clipped).toBe(true);
		const address = (await page.getByRole('textbox', { name: 'Browser URL' }).boundingBox())!;
		expect(address.x).toBeGreaterThan(right);
		expect(address.width).toBeGreaterThanOrEqual(72);
	});
}
