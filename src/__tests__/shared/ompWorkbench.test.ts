import { describe, it, expect } from 'vitest';
import {
	checkWorkingDirectoryDeleteSafety,
	DEFAULT_OMP_WORKBENCH_SETTINGS,
	formatTodoEditSteeringNote,
	resolveOmpWorkbenchSettings,
} from '../../shared/ompWorkbench';

describe('Native Workbench shared safety & settings invariants', () => {
	it('resolves partial workbench settings onto defaults without dropping valid booleans', () => {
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
});
