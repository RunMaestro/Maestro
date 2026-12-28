import fs from 'node:fs';
import path from 'node:path';
import { createMockSessionWithTab } from '../src/__tests__/helpers/mockSession';
import { expect, FIRST_RUN_SEEN_SETTINGS, test as base } from './fixtures/electron-app';

const test = base.extend({
	electronLaunchEnv: async ({ testDataDir }, use) => {
		const worktreeDir = path.join(testDataDir, 'worktree');
		fs.mkdirSync(worktreeDir);
		const parent = createMockSessionWithTab({
			id: 'studio-worktree-parent',
			name: 'Studio worktree parent',
			cwd: testDataDir,
			fullPath: testDataDir,
			projectRoot: testDataDir,
		});
		const child = createMockSessionWithTab({
			id: 'studio-worktree-child',
			name: 'Studio worktree child',
			cwd: worktreeDir,
			fullPath: worktreeDir,
			projectRoot: testDataDir,
			parentSessionId: parent.id,
			worktreeBranch: 'feature/sidebar',
		});
		fs.writeFileSync(
			path.join(testDataDir, 'maestro-sessions.json'),
			JSON.stringify({ sessions: [parent, child], activeSessionId: parent.id })
		);
		fs.writeFileSync(
			path.join(testDataDir, 'maestro-settings.json'),
			JSON.stringify({ ...FIRST_RUN_SEEN_SETTINGS, encoreFeatures: { studio: true } })
		);
		await use({ MAESTRO_USER_DATA: testDataDir });
	},
});

test('the Studio sidebar worktree button collapses and expands its rows', async ({ window }) => {
	await expect(window.locator('html[data-studio]')).toBeAttached();
	const rows = window.locator('[data-panel="left"] [data-studio-row]');
	const parent = rows.filter({ hasText: 'Studio worktree parent' });
	const child = rows.filter({ hasText: 'Studio worktree child' });
	const toggle = parent.locator('[data-studio-row-branches]');

	await expect(child).toBeVisible();
	await parent.hover();
	await expect(toggle).toHaveAttribute('aria-expanded', 'true');
	await toggle.click();
	await expect(child).toBeHidden();
	await expect(toggle).toHaveAttribute('aria-expanded', 'false');
	await toggle.click();
	await expect(child).toBeVisible();
	await expect(toggle).toHaveAttribute('aria-expanded', 'true');
});
