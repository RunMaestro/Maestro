import { expect, test } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

let server: ViteDevServer;
let url: URL;

// CSS layout needs Chromium; render the actual panel without Electron or a provider.
test.beforeAll(async () => {
	server = await createServer({
		configFile: false,
		optimizeDeps: { entries: ['e2e/fixtures/group-chat-queue-layout.tsx'] },
		server: { host: '127.0.0.1', port: 0, hmr: false },
	});
	await server.listen();
	url = new URL('/e2e/fixtures/group-chat-queue-layout.html', server.resolvedUrls!.local[0]);
});

test.afterAll(async () => {
	await server?.close();
});

for (const viewport of [
	{ width: 1280, height: 800 },
	{ width: 390, height: 844 },
]) {
	test(`a 25-line paused queue preserves the transcript at ${viewport.width}px`, async ({
		page,
	}) => {
		await page.setViewportSize(viewport);
		await page.route(url.href, async (route) => {
			const body = await server.transformIndexHtml(
				url.pathname,
				`<!doctype html>
				<html${viewport.width === 390 ? ' data-runtime="web-desktop"' : ''}>
				<link rel="stylesheet" href="/src/renderer/index.css">
				${viewport.width === 390 ? '<script>window.__MAESTRO_CONFIG__ = {};</script>' : ''}
				<div id="root"></div>
				<script type="module" src="./group-chat-queue-layout.tsx"></script>`
			);
			await route.fulfill({ contentType: 'text/html', body });
		});
		await page.goto(url.href);

		const composer = page.getByRole('textbox');
		const transcript = page.getByRole('region', { name: 'Group chat messages' });
		const header = page.getByRole('button', { name: /^(Group Chat: )?Release planning$/ });
		const transcriptMessage = transcript.getByText('Review the release checklist');
		const queue = page.locator('[data-queued-list]');

		if (viewport.width === 390) {
			await page.getByRole('button', { name: 'Show composer' }).click();
		}

		await composer.fill('Review the release checklist');
		await page.getByTitle('Send message', { exact: true }).click();
		await expect(transcriptMessage).toBeInViewport();
		await expect(page.getByText('Queue paused', { exact: true })).toBeInViewport();
		const baselineHeight = (await transcript.boundingBox())!.height;

		await composer.fill(Array.from({ length: 25 }, (_, i) => `Line ${i + 1}`).join('\n'));
		await page.getByTitle('Queue message', { exact: true }).click();
		await expect(queue).toHaveCount(1);
		await expect(composer).toHaveValue('');
		await expect(page.getByText('Queue paused: Moderator is unavailable')).toBeInViewport();
		expect((await transcript.boundingBox())!.height).toBeGreaterThan(baselineHeight * 0.65);
		await expect(page.getByText('Queued (1)', { exact: true })).toBeInViewport();
		await expect(header).toBeInViewport({ ratio: 1 });
		await expect(transcriptMessage).toBeInViewport();

		await queue.hover();
		await page.mouse.wheel(0, 600);
		await expect.poll(() => queue.evaluate((list) => list.scrollTop)).toBeGreaterThan(0);
		await expect(header).toBeInViewport({ ratio: 1 });
		await queue.getByTitle('Remove from queue').click();
		await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
		await expect(queue).toBeHidden();
		await expect.poll(async () => (await transcript.boundingBox())!.height).toBe(baselineHeight);
		await expect(transcriptMessage).toBeInViewport();
	});
}
