import { describe, it, expect } from 'vitest';
import {
	checkWorkingDirectoryDeleteSafety,
	DEFAULT_OMP_WORKBENCH_SETTINGS,
	draftItemsToTodoPhases,
	formatTodoEditSteeringNote,
	resolveOmpWorkbenchSettings,
	todoPhasesToDraftItems,
} from '../../shared/ompWorkbench';
import { ENCORE_FEATURE_DEFAULTS, resolveEncoreFeatures } from '../../shared/encoreFeatureDefaults';
import { FIRST_PARTY_PLUGINS } from '../../shared/plugins/first-party';

describe('OMP Workbench shared contract', () => {
	it('registers ompWorkbench off by default with a complete first-party plugin definition', () => {
		expect(ENCORE_FEATURE_DEFAULTS.ompWorkbench).toBe(false);
		expect(resolveEncoreFeatures({}).ompWorkbench).toBe(false);
		expect(resolveEncoreFeatures({ ompWorkbench: true }).ompWorkbench).toBe(true);
		const plugin = FIRST_PARTY_PLUGINS.ompWorkbench;
		expect(plugin.id).toBe('com.maestro.omp-workbench');
		expect(plugin.encoreFlag).toBe('ompWorkbench');
		expect(plugin.usage.overview.length).toBeGreaterThan(0);
	});

	it('resolves partial OMP Workbench settings onto defaults without dropping valid booleans', () => {
		const resolved = resolveOmpWorkbenchSettings({
			warmRpc: false,
			powerStatusBar: 'invalid',
		});
		expect(resolved).toEqual({
			...DEFAULT_OMP_WORKBENCH_SETTINGS,
			warmRpc: false,
			powerStatusBar: true,
		});
	});

	describe('checkWorkingDirectoryDeleteSafety', () => {
		const winHome = 'C:\\Users\\Administrator';

		it('blocks home directory, drive roots, system directories, and ~/Software', () => {
			expect(
				checkWorkingDirectoryDeleteSafety({ targetPath: winHome, homeDir: winHome }).allowed
			).toBe(false);
			expect(
				checkWorkingDirectoryDeleteSafety({
					targetPath: 'C:\\Users\\Administrator\\Software',
					homeDir: winHome,
				}).allowed
			).toBe(false);
			expect(
				checkWorkingDirectoryDeleteSafety({ targetPath: 'C:\\', homeDir: winHome }).allowed
			).toBe(false);
			expect(
				checkWorkingDirectoryDeleteSafety({ targetPath: '/', homeDir: '/Users/dev' }).allowed
			).toBe(false);
			expect(
				checkWorkingDirectoryDeleteSafety({
					targetPath: 'C:\\Windows\\System32',
					homeDir: winHome,
				}).allowed
			).toBe(false);
		});

		it('blocks shared sessions, nested git repo containers, and non-worktree directories', () => {
			const repoPath = 'C:\\Users\\Administrator\\Software\\Maestro';
			expect(
				checkWorkingDirectoryDeleteSafety({
					targetPath: repoPath,
					homeDir: winHome,
					sharedByOtherSessions: true,
				}).allowed
			).toBe(false);
			expect(
				checkWorkingDirectoryDeleteSafety({
					targetPath: repoPath,
					homeDir: winHome,
					containsNestedRepos: true,
				}).allowed
			).toBe(false);
			expect(
				checkWorkingDirectoryDeleteSafety({
					targetPath: repoPath,
					homeDir: winHome,
					isWorktreeChild: false,
				}).allowed
			).toBe(false);
		});

		it('allows isolated worktree children that are not protected or shared', () => {
			const wtPath = 'C:\\Users\\Administrator\\Software\\Maestro\\.worktrees\\feat-x';
			expect(
				checkWorkingDirectoryDeleteSafety({
					targetPath: wtPath,
					homeDir: winHome,
					isWorktreeChild: true,
					sharedByOtherSessions: false,
					containsNestedRepos: false,
				})
			).toEqual({ allowed: true, reason: null });
		});
	});

	it('formats edited live todos into a concise steering note', () => {
		const note = formatTodoEditSteeringNote([
			{ id: '1', content: 'Keep warm RPC alive', status: 'completed' },
			{ id: '2', content: 'Add bgjobs drawer', status: 'in_progress' },
			{ id: '3', content: 'Test delete guards', status: 'pending' },
		]);
		expect(note).toContain('- [x] Keep warm RPC alive');
		expect(note).toContain('- [-] Add bgjobs drawer');
		expect(note).toContain('- [ ] Test delete guards');
	});

	it('round-trips live todo phases and draft items cleanly', () => {
		const phases = draftItemsToTodoPhases([
			{ id: '1', content: 'Task A', status: 'in_progress' },
			{ id: '2', content: 'Task B', status: 'completed' },
		]);
		expect(phases).toEqual([
			{
				name: 'Tasks',
				tasks: [
					{ content: 'Task A', status: 'in_progress' },
					{ content: 'Task B', status: 'completed' },
				],
			},
		]);
		const drafts = todoPhasesToDraftItems(phases);
		expect(drafts).toHaveLength(2);
		expect(drafts[0].content).toBe('Task A');
		expect(drafts[0].status).toBe('in_progress');
		expect(drafts[1].status).toBe('completed');
		expect(draftItemsToTodoPhases([])).toEqual([]);
	});

	it('defaults composerVimMode to false and preserves explicit opt-in', () => {
		expect(DEFAULT_OMP_WORKBENCH_SETTINGS.composerVimMode).toBe(false);
		expect(resolveOmpWorkbenchSettings({ composerVimMode: true }).composerVimMode).toBe(true);
	});
});
