import fs from 'node:fs';
import path from 'node:path';
import { createMockSessionWithTab } from '../src/__tests__/helpers/mockSession';
import { expect, FIRST_RUN_SEEN_SETTINGS, test as base } from './fixtures/electron-app';

const test = base.extend({
	electronLaunchEnv: async ({ testDataDir }, use) => {
		const worktreeDir = path.join(testDataDir, 'worktree');
		const group = {
			id: 'studio-worktree-group',
			name: 'Worktree agents',
			emoji: '📁',
			collapsed: false,
		};
		fs.mkdirSync(worktreeDir);
		const parent = createMockSessionWithTab({
			id: 'studio-worktree-parent',
			name: 'Studio worktree parent',
			groupId: group.id,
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
		const thread = createMockSessionWithTab({
			id: 'studio-project-thread',
			name: 'Studio project thread',
			sessionKind: 'conversation',
			cwd: testDataDir,
			fullPath: testDataDir,
			projectRoot: testDataDir,
		});
		fs.writeFileSync(
			path.join(testDataDir, 'maestro-groups.json'),
			JSON.stringify({ groups: [group] })
		);
		fs.writeFileSync(
			path.join(testDataDir, 'maestro-sessions.json'),
			JSON.stringify({ sessions: [parent, child, thread], activeSessionId: parent.id })
		);
		fs.writeFileSync(
			path.join(testDataDir, 'maestro-settings.json'),
			JSON.stringify({ ...FIRST_RUN_SEEN_SETTINGS, encoreFeatures: { studio: true } })
		);
		await use({ MAESTRO_USER_DATA: testDataDir });
	},
});

test('Studio sidebar controls are visible and usable without hovering first', async ({
	window,
}) => {
	await expect(window.locator('html[data-studio]')).toBeAttached();
	const sidebar = window.locator('[data-panel="left"]');
	const rows = sidebar.locator('[data-studio-row]');
	const parent = rows.filter({ hasText: 'Studio worktree parent' });
	const child = rows.filter({ hasText: 'Studio worktree child' });
	const branchMark = child.locator('[data-studio-mark="branch"]');
	const toggle = parent.locator('[data-studio-row-branches]');
	const menu = parent.getByRole('button', { name: 'More actions for Studio worktree parent' });
	const group = sidebar.getByRole('button', { name: 'Worktree agents' });
	const project = sidebar.locator('[data-studio-project-header] > button[aria-expanded]');

	await expect(child).toBeVisible();
	await expect(toggle).toHaveAttribute('aria-expanded', 'true');
	await expect(toggle).toBeVisible();
	await expect(toggle).toHaveCSS('opacity', '1');
	await expect(branchMark).toBeVisible();
	await expect(branchMark).toHaveCSS('opacity', '1');
	await expect(group.locator('svg').first()).toHaveCSS('opacity', '1');
	await expect(project.locator('svg').first()).toHaveCSS('opacity', '1');
	await expect(menu).toBeInViewport();
	await expect(menu).toHaveCSS('opacity', '1');
	await menu.click();
	await expect(window.getByRole('menu', { name: 'Agent actions' })).toBeVisible();
	await expect(window.getByRole('menuitem', { name: 'Git', exact: true })).toBeVisible();
	await window.keyboard.press('Escape');
	await window.mouse.move(0, 0);

	await toggle.click();
	await expect(child).toBeHidden();
	await expect(toggle).toHaveAttribute('aria-expanded', 'false');
	await toggle.click();
	await expect(child).toBeVisible();
	await expect(toggle).toHaveAttribute('aria-expanded', 'true');
});
