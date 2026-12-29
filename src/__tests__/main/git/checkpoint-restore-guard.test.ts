import { describe, it, expect, vi, beforeEach } from 'vitest';

// `rev-parse --show-toplevel` answers with the deepest root that holds the
// directory, as git does. The same paths exist on the SSH host.
const ROOTS = ['/repo', '/repo/.wt/nested', '/srv/app'];

vi.mock('../../../main/utils/remote-git', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/utils/remote-git')>()),
	execGit: vi.fn(async (_args: string[], localCwd: string, _ssh?: unknown, remoteCwd?: string) => {
		const dir = remoteCwd || localCwd;
		const root = ROOTS.filter((r) => dir === r || dir.startsWith(`${r}/`)).sort(
			(a, b) => b.length - a.length
		)[0];
		return root
			? { exitCode: 0, stdout: `${root}\n`, stderr: '' }
			: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' };
	}),
}));

const state = vi.hoisted(() => ({
	agents: [] as Record<string, unknown>[],
	cliBusy: new Set<string>(),
	pluginRuns: {} as Record<string, number>,
}));
vi.mock('../../../main/stores', () => ({ getSessionsStore: () => ({ get: () => state.agents }) }));
vi.mock('../../../shared/cli-activity', () => ({ getSessionIdsBusyWithCli: () => state.cliBusy }));
vi.mock('../../../main/utils/headless-agent-activity', () => ({
	getHeadlessAgentActivity: () => ({ revision: 0, counts: state.pluginRuns }),
}));

import {
	checkpointRestoreBlocker,
	configureCheckpointRestoreGuard,
	type CueWorkTreeRun,
} from '../../../main/git/checkpoint-restore-guard';
import {
	getAutoRunStateTracker,
	resetAutoRunStateTracker,
} from '../../../main/autorun/autorun-state-tracker';
import {
	beginRemoteSync,
	__resetBranchSwitchGuardForTests,
	type WorkTreeProcess,
} from '../../../main/utils/branch-switch-guard';
import { TAB_NAMING_SESSION_PREFIX } from '../../../main/constants';
import type { CheckpointTarget } from '../../../main/git/checkpoints';
import type { SshRemoteConfig } from '../../../shared/types';

const MAIN = '11111111-2222-3333-4444-555555555555';
const DOCS = '66666666-7777-8888-9999-000000000000';
const SSH = { enabled: true, remoteId: 'box', workingDirOverride: '/srv/app' };
const LOCAL: CheckpointTarget = { cwd: '/repo' };
const REMOTE: CheckpointTarget = {
	cwd: '/home/me',
	remoteCwd: '/srv/app',
	sshRemote: { id: 'box' } as SshRemoteConfig,
};

let processes: WorkTreeProcess[];
let cueRuns: CueWorkTreeRun[];

const proc = (sessionId: string, cwd = '/repo', extra: Partial<WorkTreeProcess> = {}) =>
	processes.push({ sessionId, cwd, isTerminal: false, ...extra });
const agent = (id: string, extra: Record<string, unknown> = {}) =>
	state.agents.push({ id, cwd: '/repo', ...extra });
const blocked = (target = LOCAL, caller?: string) => checkpointRestoreBlocker(target, caller)();

describe('checkpointRestoreBlocker', () => {
	beforeEach(() => {
		processes = [];
		cueRuns = [];
		state.agents.length = 0;
		state.cliBusy.clear();
		state.pluginRuns = {};
		resetAutoRunStateTracker();
		__resetBranchSwitchGuardForTests();
		configureCheckpointRestoreGuard({
			getProcessManager: () => ({ getAll: () => processes }),
			getAgentName: (id) => ({ [MAIN]: 'Maestro', [DOCS]: 'Docs' })[id],
			getCueRuns: () => cueRuns,
		});
	});

	it('allows a restore when nothing works in the tree', async () => {
		agent(MAIN);
		proc(`${MAIN}-terminal`, '/repo', { isTerminal: true });
		proc(`${DOCS}-ai-t1`, '/elsewhere');
		proc(`${DOCS}-ai-t2`, '/repo/.wt/nested');
		expect(await blocked()).toBeNull();
	});

	it('refuses during a push, and allows it after', async () => {
		const release = await beginRemoteSync('push', '/repo');
		expect(await blocked()).toMatch(/git push is running/);
		release();
		expect(await blocked()).toBeNull();
	});

	it('names every agent that works in the tree', async () => {
		proc(`${MAIN}-ai-t1`);
		proc(`${DOCS}-ai-t1`, '/repo/packages/app');
		expect(await blocked()).toBe(
			'Maestro and Docs are working in this working tree. Wait for them to finish before you restore a checkpoint.'
		);
	});

	it.each<[string, () => void]>([
		['a Cue run', () => cueRuns.push({ agentId: MAIN, cwd: '/repo', overSsh: false })],
		['a plugin run', () => (state.pluginRuns = { [MAIN]: 1 })],
		['a maestro-cli playbook', () => state.cliBusy.add(MAIN)],
		[
			'an Auto Run between two tasks',
			() => getAutoRunStateTracker().update(MAIN, { isRunning: true }),
		],
	])('refuses during %s, which the process manager does not list', async (_name, start) => {
		agent(MAIN);
		start();
		expect(await blocked()).toMatch(/^Maestro is working in this working tree/);
	});

	it('allows a restore while an Auto Run is paused on an error', async () => {
		agent(MAIN);
		getAutoRunStateTracker().update(MAIN, { isRunning: true, errorPaused: true });
		expect(await blocked()).toBeNull();
	});

	it('refuses for a Cue process whose run the engine no longer lists', async () => {
		cueRuns.push({ cwd: '/repo', overSsh: false });
		expect(await blocked()).toMatch(/^An agent is working/);
	});

	describe('over SSH', () => {
		beforeEach(() => agent(MAIN, { cwd: '/home/me', sessionSshRemoteConfig: SSH }));

		it.each<[string, () => void]>([
			['turn', () => proc(`${MAIN}-ai-t1`, '/home/me', { sshRemoteId: 'box' })],
			['Cue run', () => cueRuns.push({ agentId: MAIN, cwd: '/home/me', overSsh: true })],
			['Auto Run', () => getAutoRunStateTracker().update(MAIN, { isRunning: true })],
		])('finds a %s in the remote folder the agent really runs in', async (_name, start) => {
			start();
			expect(await blocked(REMOTE)).toMatch(/^Maestro is working/);
			expect(await blocked()).toBeNull();
		});
	});

	it('ignores a busy agent whose tree is on a paired machine', async () => {
		agent(MAIN, { sessionSshRemoteConfig: { enabled: true, remoteId: 'paired:station-1' } });
		getAutoRunStateTracker().update(MAIN, { isRunning: true });
		expect(await blocked()).toBeNull();
	});

	describe('called from an agent turn', () => {
		beforeEach(() => agent(MAIN));

		it('lets the turn restore its own tree', async () => {
			proc(`${MAIN}-ai-t1`);
			expect(await blocked(LOCAL, MAIN)).toBeNull();
			expect(await blocked()).not.toBeNull();
		});

		it('lets the first turn of a tab restore while the tab is still being named', async () => {
			proc(`${MAIN}-ai-t1`);
			proc(`${TAB_NAMING_SESSION_PREFIX}1`);
			expect(await blocked(LOCAL, MAIN)).toBeNull();
		});

		it('lets an Auto Run task restore the tree of its run', async () => {
			getAutoRunStateTracker().update(MAIN, { isRunning: true });
			// The shell of a task carries the id of its process, not of its agent.
			const task = `${MAIN}-batch-1`;
			proc(task);
			expect(await blocked(LOCAL, task)).toBeNull();
			expect(await blocked(LOCAL, MAIN)).toBeNull();

			proc(`${DOCS}-ai-t1`);
			expect(await blocked(LOCAL, task)).toContain('Docs is working');
		});

		it.each<[string, () => void]>([
			['a second turn of the same agent', () => proc(`${MAIN}-ai-t2`)],
			['another agent', () => proc(`${DOCS}-ai-t1`)],
			[
				'an Auto Run on the same agent',
				() => getAutoRunStateTracker().update(MAIN, { isRunning: true }),
			],
		])('still refuses because of %s', async (_name, start) => {
			proc(`${MAIN}-ai-t1`);
			start();
			expect(await blocked(LOCAL, MAIN)).not.toBeNull();
		});
	});
});
