import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../../helpers/mockElectron';
import { registerBranchHandlers } from '../../../../../main/ipc/handlers/git/branch';
import { execGit } from '../../../../../main/utils/remote-git';
import { getSshRemoteById } from '../../../../../main/stores';

vi.mock('electron', async () =>
	(await import('../../../../helpers/mockElectron')).createMockElectron()
);
vi.mock('../../../../../main/stores', () => ({ getSshRemoteById: vi.fn() }));
vi.mock('../../../../../main/utils/remote-git', () => ({
	execGit: vi.fn(),
	execGitReadOnly: vi.fn(),
	isGitTimeout: () => false,
}));
vi.mock('../../../../../main/utils/branch-switch-guard', () => ({ branchSwitchBlocker: vi.fn() }));
vi.mock('../../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const ok = { exitCode: 0, stdout: '', stderr: '' };
const ipc = createIpcMainHarness(ipcMain);
const handlers = ipc.handlers;
beforeEach(() => {
	vi.clearAllMocks();
	ipc.clear();
	vi.mocked(execGit).mockResolvedValue(ok);
	vi.mocked(getSshRemoteById).mockReturnValue(undefined);
	registerBranchHandlers({ settingsStore: { get: vi.fn() }, getMainWindow: () => null });
});

describe('git path actions', () => {
	it.each([
		['stage', ['add', '--', 'file with spaces.ts', '*.ts']],
		['unstage', ['restore', '--staged', '--', 'file with spaces.ts', '*.ts']],
	])('constructs literal %s arguments', async (action, args) => {
		expect(
			await handlers.get(`git:${action}`)!({}, '/repo', ['file with spaces.ts', '*.ts'])
		).toEqual({ success: true });
		expect(execGit).toHaveBeenCalledWith(
			['--literal-pathspecs', ...args],
			'/repo',
			undefined,
			undefined
		);
	});

	it('accepts the explicit repository root for CLI Stage all parity', async () => {
		expect(await handlers.get('git:stage')!({}, '/repo', ['.'])).toEqual({ success: true });
		expect(execGit).toHaveBeenCalledWith(
			['--literal-pathspecs', 'add', '--', '.'],
			'/repo',
			undefined,
			undefined
		);
	});

	it.each([
		'../outside',
		'dir/../file',
		'/outside',
		'C:\\outside',
		'\\\\server\\share',
		'.git/config',
		'',
		'bad\0path',
	])('rejects unsafe path %j before executing', async (file) => {
		const result = await handlers.get('git:revert')!({}, '/repo', [file]);
		expect(result).toEqual(expect.objectContaining({ success: false, error: expect.any(String) }));
		expect(execGit).not.toHaveBeenCalled();
	});

	it('fails closed for an unresolved SSH remote', async () => {
		expect(await handlers.get('git:stage')!({}, '/remote/repo', ['a'], 'missing')).toEqual({
			success: false,
			error: 'SSH remote not found: missing',
		});
		expect(execGit).not.toHaveBeenCalled();
	});

	it('passes SSH configuration and remote cwd to git', async () => {
		const remote = {
			id: 'remote',
			host: 'host',
			username: 'me',
			port: 22,
			name: 'Remote',
			enabled: true,
		};
		vi.mocked(getSshRemoteById).mockReturnValue(remote);
		await handlers.get('git:stage')!({}, '/local', ['a'], 'remote', '/remote');
		expect(execGit).toHaveBeenCalledWith(
			['--literal-pathspecs', 'add', '--', 'a'],
			'/local',
			remote,
			'/remote'
		);
	});

	it('restores HEAD files and deletes only explicitly selected new files', async () => {
		vi.mocked(execGit)
			.mockResolvedValueOnce({ ...ok, stdout: 'hash' })
			.mockResolvedValueOnce({ ...ok, stdout: 'tracked\0' })
			.mockResolvedValueOnce({ ...ok, stdout: 'tracked\0added\0' })
			.mockResolvedValueOnce({ ...ok, stdout: 'untracked\0' });
		expect(
			await handlers.get('git:revert')!({}, '/repo', ['tracked', 'added', 'untracked'])
		).toEqual({ success: true });
		const calls = vi.mocked(execGit).mock.calls.map(([args]) => args);
		expect(calls.slice(4)).toEqual([
			[
				'--literal-pathspecs',
				'restore',
				'--source=HEAD',
				'--staged',
				'--worktree',
				'--',
				'tracked',
			],
			['--literal-pathspecs', 'rm', '-f', '--', 'added'],
			['--literal-pathspecs', 'clean', '-f', '--', 'untracked'],
		]);
	});

	it('reports git errors without claiming success', async () => {
		vi.mocked(execGit).mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'index locked' });
		expect(await handlers.get('git:stage')!({}, '/repo', ['a'])).toEqual({
			success: false,
			error: 'index locked',
		});
	});
});
