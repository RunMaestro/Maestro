import { describe, it, expect, vi, beforeEach } from 'vitest';

// Work trees on the fake disk. `rev-parse --show-toplevel` answers with the
// deepest root that contains the directory, as git does.
const ROOTS = ['/repo', '/repo/.wt/nested', '/worktrees/feature', '/worktrees/ends in a space '];
// Symlinks on the SSH host. Git answers with the real path.
const REMOTE_LINKS: Record<string, string> = { '/home/me/project': '/repo' };

vi.mock('../../../main/utils/remote-git', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/utils/remote-git')>()),
	execGit: vi.fn(async (_args: string[], localCwd: string, ssh?: unknown, remoteCwd?: string) => {
		const asked = remoteCwd || localCwd;
		const dir = (ssh ? REMOTE_LINKS[asked] : undefined) ?? asked;
		const root = ROOTS.filter((r) => dir === r || dir.startsWith(`${r}/`)).sort(
			(a, b) => b.length - a.length
		)[0];
		return root
			? { exitCode: 0, stdout: `${root}\n`, stderr: '' }
			: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' };
	}),
}));

import {
	beginRemoteSync,
	branchSwitchBlocker,
	openGuardedWorkTree,
	__resetBranchSwitchGuardForTests,
	type WorkTreeProcess,
} from '../../../main/utils/branch-switch-guard';
import { execGit, READ_ONLY_GIT_TIMEOUT_MS } from '../../../main/utils/remote-git';
import type { SshRemoteConfig } from '../../../shared/types';

const AGENT = '11111111-2222-3333-4444-555555555555';
const OTHER = '66666666-7777-8888-9999-000000000000';
const NAMES: Record<string, string> = { [AGENT]: 'Maestro', [OTHER]: 'Docs' };

function deps(processes: WorkTreeProcess[]) {
	return {
		getProcessManager: () => ({ getAll: () => processes }),
		getAgentName: (id: string) => NAMES[id],
	};
}

function proc(
	sessionId: string,
	cwd: string,
	extra: Partial<WorkTreeProcess> = {}
): WorkTreeProcess {
	return { sessionId, cwd, isTerminal: false, ...extra };
}

describe('branchSwitchBlocker', () => {
	beforeEach(() => __resetBranchSwitchGuardForTests());

	it('allows a switch when nothing runs in the work tree', async () => {
		expect(await branchSwitchBlocker(deps([]), '/repo')).toBeNull();
	});

	it('refuses while a push runs in the same work tree, and allows it after', async () => {
		const release = await beginRemoteSync('push', '/repo/src');
		expect(await branchSwitchBlocker(deps([]), '/repo')).toMatch(/git push is running/);
		release();
		expect(await branchSwitchBlocker(deps([]), '/repo')).toBeNull();
	});

	it('keeps refusing until every overlapping push/pull has released', async () => {
		const a = await beginRemoteSync('push', '/repo');
		const b = await beginRemoteSync('pull', '/repo');
		a();
		a(); // a double release must not drop the other run's hold
		expect(await branchSwitchBlocker(deps([]), '/repo')).not.toBeNull();
		b();
		expect(await branchSwitchBlocker(deps([]), '/repo')).toBeNull();
	});

	it('does not let a push in a worktree block the main checkout', async () => {
		await beginRemoteSync('push', '/worktrees/feature');
		expect(await branchSwitchBlocker(deps([]), '/repo')).toBeNull();
	});

	it('refuses while an agent runs a turn anywhere in the work tree, and names it', async () => {
		const result = await branchSwitchBlocker(
			deps([proc(`${AGENT}-ai-tab1`, '/repo/packages/app')]),
			'/repo'
		);
		expect(result).toBe(
			'Maestro has a turn running in this working tree. Wait for it to finish before you change branch.'
		);
	});

	it('counts Auto Run and Cue processes, and names each agent once', async () => {
		const result = await branchSwitchBlocker(
			deps([
				proc(`${AGENT}-batch-123`, '/repo'),
				proc(`${AGENT}-ai-tab2`, '/repo'),
				proc(`${OTHER}-cue-run9`, '/repo'),
			]),
			'/repo'
		);
		expect(result).toMatch(/^Maestro and Docs have turns running/);
	});

	it('ignores shell tabs, other work trees, and other hosts', async () => {
		const result = await branchSwitchBlocker(
			deps([
				proc(`${AGENT}-terminal`, '/repo', { isTerminal: true }),
				proc(`${AGENT}-ai-tab1`, '/worktrees/feature'),
				proc(`${AGENT}-ai-tab2`, '/repo/.wt/nested'),
				proc(`${OTHER}-ai-tab1`, '/repo', { sshRemoteId: 'remote-1' }),
				proc(`${OTHER}-ai-tab2`, '/elsewhere'),
			]),
			'/repo'
		);
		expect(result).toBeNull();
	});

	it('sees a turn in a work tree whose name ends in a space', async () => {
		const tree = '/worktrees/ends in a space ';
		const result = await branchSwitchBlocker(deps([proc(`${AGENT}-ai-tab1`, tree)]), tree);
		expect(result).toMatch(/^Maestro/);
	});

	it('follows a symlink on the SSH host, and keeps a nested work tree apart', async () => {
		const ssh = { id: 'box' } as SshRemoteConfig;
		const tree = await openGuardedWorkTree('/not/here', ssh, '/repo');
		expect(await tree!.holds('/home/me/project', 'box')).toBe(true);
		expect(await tree!.holds('/repo/src', 'box')).toBe(true);
		expect(await tree!.holds('/repo/.wt/nested', 'box')).toBe(false);
		expect(await tree!.holds('/home/me/project', 'other-box')).toBe(false);
	});

	it.each([
		['ran out of time', { exitCode: 'ETIMEDOUT' }],
		['lost the connection', { exitCode: 255 }],
		['was not reached because ssh did not start', { exitCode: 'ENOENT' }],
		['was cut off by a signal', { exitCode: 1, signal: 'SIGKILL' as const }],
	])('counts a directory as inside when the SSH host %s, and asks once', async (_how, failure) => {
		const tree = await openGuardedWorkTree('/not/here', { id: 'box' } as SshRemoteConfig, '/repo');
		vi.mocked(execGit).mockClear();
		vi.mocked(execGit).mockResolvedValueOnce({ stdout: '', stderr: '', ...failure });
		expect(await tree!.holds('/home/me/project', 'box')).toBe(true);
		expect(await tree!.holds('/worktrees/feature', 'box')).toBe(true);
		expect(await tree!.holds('/home/me/project', 'other-box')).toBe(false);
		expect(execGit).toHaveBeenCalledTimes(1);
		expect(vi.mocked(execGit).mock.calls[0][4]).toEqual({ timeout: READ_ONLY_GIT_TIMEOUT_MS });
	});

	it.each([
		['ran out of time', { exitCode: 'ETIMEDOUT' }],
		['lost the connection', { exitCode: 255 }],
		['was not reached because ssh did not start', { exitCode: 'ENOENT' }],
		['was cut off by a signal', { exitCode: 1, signal: 'SIGKILL' as const }],
	])('counts all work on an SSH host that %s on the first question', async (_how, failure) => {
		const ssh = { id: 'box' } as SshRemoteConfig;
		const lost = () =>
			vi.mocked(execGit).mockResolvedValueOnce({ stdout: '', stderr: '', ...failure });
		const blocker = (processes: WorkTreeProcess[]) => {
			lost();
			return branchSwitchBlocker(deps(processes), '/not/here', ssh, '/repo');
		};
		const turn = proc(`${AGENT}-ai-tab1`, '/worktrees/feature', { sshRemoteId: 'box' });

		vi.mocked(execGit).mockClear();
		expect(await blocker([turn])).toMatch(/^Maestro has a turn running/);
		expect(execGit).toHaveBeenCalledTimes(1);
		expect(vi.mocked(execGit).mock.calls[0][4]).toEqual({ timeout: READ_ONLY_GIT_TIMEOUT_MS });
		expect(await blocker([{ ...turn, sshRemoteId: 'box-2' }, proc(OTHER, '/repo')])).toBeNull();

		await beginRemoteSync('pull', '/not/here', { ...ssh, id: 'box-2' }, '/repo');
		await beginRemoteSync('pull', '/repo');
		const release = await beginRemoteSync('push', '/not/here', ssh, '/worktrees/feature');
		expect(await blocker([])).toMatch(/^A git push is running/);
		release();
		expect(await blocker([])).toBeNull();
	});

	it('sees a turn in a directory whose name starts with two dots', async () => {
		const turn = (dir: string) => deps([proc(`${AGENT}-ai-tab1`, dir)]);
		expect(await branchSwitchBlocker(turn('/repo/..cache/app'), '/repo')).toMatch(/^Maestro/);
		expect(await branchSwitchBlocker(turn('/repo/../elsewhere'), '/repo')).toBeNull();
	});

	it('prefers projectPath over cwd (SSH spawns run locally from home)', async () => {
		const result = await branchSwitchBlocker(
			deps([proc(`${AGENT}-ai-tab1`, '/Users/me', { projectPath: '/repo' })]),
			'/repo'
		);
		expect(result).toMatch(/^Maestro/);
	});

	it('says "An agent" when the process id does not map to a known agent', async () => {
		const result = await branchSwitchBlocker(deps([proc('group-chat-xyz', '/repo')]), '/repo');
		expect(result).toMatch(/^An agent has a turn running/);
	});

	it('defers to git when the directory is not a repository', async () => {
		await beginRemoteSync('push', '/nowhere');
		expect(
			await branchSwitchBlocker(deps([proc(`${AGENT}-ai-t`, '/nowhere')]), '/nowhere')
		).toBeNull();
	});
});
