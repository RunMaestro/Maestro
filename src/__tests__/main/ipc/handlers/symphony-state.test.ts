/**
 * The Symphony state file under overlapping calls.
 *
 * Real files in a temp folder: the faults here are in how reads and writes of
 * one file interleave, which a mocked `fs` cannot show. Only git, gh and the
 * network are mocked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain } from 'electron';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import {
	createGitExecImpl,
	createSymphonyDeps,
	createSymphonyState,
	execOk,
	mockGitHubJson,
} from '../../../helpers/symphonyTestHelpers';
import { registerSymphonyHandlers } from '../../../../main/ipc/handlers/symphony';
import { execFileNoThrow } from '../../../../main/utils/execFile';
import type { SymphonyState } from '../../../../shared/symphony-types';

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);
vi.mock('../../../../main/utils/execFile', () => ({ execFileNoThrow: vi.fn() }));
vi.mock('../../../../main/utils/cliDetection', () => ({
	resolveGhPath: vi.fn().mockResolvedValue('gh'),
}));
vi.mock('../../../../main/utils/symphony-fork', () => ({
	ensureForkSetup: vi.fn().mockResolvedValue({ isFork: false }),
}));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** A call that has started and stays open until the test lets it finish. */
function gate() {
	let open!: () => void;
	let reached!: () => void;
	const opened = new Promise<void>((resolve) => (open = resolve));
	const started = new Promise<void>((resolve) => (reached = resolve));
	return {
		started,
		open,
		wait: () => {
			reached();
			return opened;
		},
	};
}

describe('Symphony state file under overlapping calls', () => {
	const ipc = createIpcMainHarness(ipcMain);
	let dataDir: string;
	let stateFile: string;

	const readFile = async () => JSON.parse(await fs.readFile(stateFile, 'utf-8')) as SymphonyState;
	const seed = async (state: unknown) => {
		await fs.mkdir(path.dirname(stateFile), { recursive: true });
		await fs.writeFile(
			stateFile,
			typeof state === 'string' ? state : JSON.stringify(state, null, 2)
		);
	};
	const register = (id: string, extra: Record<string, unknown> = {}) =>
		ipc.invoke('symphony:registerActive', {
			contributionId: id,
			sessionId: `agent-${id}`,
			repoSlug: 'owner/repo',
			repoName: 'repo',
			issueNumber: 1,
			issueTitle: 'Issue',
			localPath: path.join(dataDir, 'clone'),
			branchName: 'symphony/issue-1',
			totalDocuments: 1,
			agentType: 'claude-code',
			...extra,
		});
	const withPr = { draftPrNumber: 7, draftPrUrl: 'https://github.com/owner/repo/pull/7' };
	const activeIds = async () => (await readFile()).active.map((c) => c.id).sort();

	beforeEach(async () => {
		vi.clearAllMocks();
		ipc.clear();
		dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-symphony-state-'));
		stateFile = path.join(dataDir, 'symphony', 'symphony-state.json');
		vi.mocked(execFileNoThrow).mockImplementation(createGitExecImpl() as never);
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => mockGitHubJson([]))
		);
		registerSymphonyHandlers(createSymphonyDeps(dataDir).mockDeps);
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		await fs.rm(dataDir, { recursive: true, force: true });
	});

	it('keeps every contribution when many register at once', async () => {
		const ids = Array.from({ length: 20 }, (_, i) => `c${String(i).padStart(2, '0')}`);

		await Promise.all(
			ids.map((id, i) => register(id, { issueTitle: 'x'.repeat((20 - i) * 2000) }))
		);

		expect(await activeIds()).toEqual(ids);
	});

	it('never shows a reader a half-written file', async () => {
		const history = Array.from({ length: 400 }, (_, i) => ({
			id: `h${i}`,
			repoSlug: 'owner/repo',
			issueTitle: 'x'.repeat(2000),
			completedAt: new Date(i).toISOString(),
		}));
		await seed(createSymphonyState({ history }));
		await register('c1');

		const seen = new Set<number>();
		const read = async () => {
			// One after another, so some land while the write is on its way
			for (let i = 0; i < 4; i++) {
				const { contributions } = await ipc.invoke<{ contributions: unknown[] }>(
					'symphony:getCompleted'
				);
				seen.add(contributions.length);
			}
		};
		for (let i = 0; i < 15; i++) {
			await Promise.all([
				ipc.invoke('symphony:updateStatus', { contributionId: 'c1', timeSpent: i }),
				read(),
			]);
		}

		expect([...seen]).toEqual([400]);
	});

	it('moves an unreadable file aside, and does not write over it', async () => {
		const damaged = '{"active":[],"history":[{"id":"old"';
		await seed(damaged);

		await register('c1');

		expect(await activeIds()).toEqual(['c1']);
		const kept = (await fs.readdir(path.dirname(stateFile))).filter((f) => f.includes('.corrupt-'));
		expect(kept).toHaveLength(1);
		expect(await fs.readFile(path.join(path.dirname(stateFile), kept[0]), 'utf-8')).toBe(damaged);
	});

	it('leaves the file alone when it cannot be read', async () => {
		// A folder in its place reads as EISDIR: there, but not readable.
		await fs.mkdir(stateFile, { recursive: true });

		const result = await register('c1').catch(() => ({ success: false }));

		expect(result).toMatchObject({ success: false });
		expect((await fs.stat(stateFile)).isDirectory()).toBe(true);
	});

	it('starts empty when there is no file, whatever was credited before', async () => {
		await ipc.invoke('symphony:manualCredit', {
			repoSlug: 'owner/earlier',
			repoName: 'earlier',
			issueNumber: 1,
			issueTitle: 'Issue',
			prNumber: 7,
			prUrl: withPr.draftPrUrl,
		});
		await fs.rm(stateFile);

		const { state } = await ipc.invoke<{ state: SymphonyState }>('symphony:getState');

		expect(state.stats.repositoriesContributed).toEqual([]);
	});

	describe('a change made while another call waits on git, gh or GitHub', () => {
		it('survives a contribution start', async () => {
			const clone = gate();
			const git = createGitExecImpl();
			vi.mocked(execFileNoThrow).mockImplementation((async (cmd: string, args?: string[]) => {
				if (args?.[0] === 'clone') await clone.wait();
				return git(cmd, args);
			}) as never);

			const start = ipc.invoke('symphony:start', {
				repoSlug: 'owner/started',
				repoUrl: 'https://github.com/owner/started',
				repoName: 'started',
				issueNumber: 5,
				issueTitle: 'Started',
				documentPaths: [],
				agentType: 'claude-code',
				sessionId: 'agent-started',
			});
			await clone.started;
			await register('meanwhile');
			clone.open();
			await start;

			const { active } = await readFile();
			expect(active.map((c) => c.repoSlug).sort()).toEqual(['owner/repo', 'owner/started']);
		});

		it('survives a contribution completion', async () => {
			await register('done', withPr);
			const ready = gate();
			const git = createGitExecImpl();
			vi.mocked(execFileNoThrow).mockImplementation((async (cmd: string, args?: string[]) => {
				if (args?.[1] === 'ready') await ready.wait();
				return git(cmd, args);
			}) as never);

			const complete = ipc.invoke('symphony:complete', { contributionId: 'done' });
			await ready.started;
			await register('meanwhile');
			ready.open();
			await complete;

			expect(await activeIds()).toEqual(['meanwhile']);
			expect((await readFile()).history.map((c) => c.id)).toEqual(['done']);
		});

		it('survives a cancel that removes the clone', async () => {
			await fs.mkdir(path.join(dataDir, 'clone', '.git'), { recursive: true });
			await register('dropped');
			const origin = gate();
			vi.mocked(execFileNoThrow).mockImplementation((async () => {
				await origin.wait();
				return execOk('https://github.com/owner/repo.git');
			}) as never);

			const cancel = ipc.invoke('symphony:cancel', 'dropped', true);
			await origin.started;
			await register('meanwhile');
			origin.open();
			await cancel;

			expect(await activeIds()).toEqual(['meanwhile']);
		});

		it.each(['symphony:checkPRStatuses', 'symphony:syncContribution'])(
			'survives %s',
			async (channel) => {
				await register('merged', withPr);
				const github = gate();
				vi.stubGlobal(
					'fetch',
					vi.fn(async () => {
						await github.wait();
						return mockGitHubJson({
							state: 'closed',
							merged: true,
							merged_at: '2026-01-02T00:00:00Z',
						});
					})
				);

				const check = ipc.invoke(channel, 'merged');
				await github.started;
				await register('meanwhile');
				await ipc.invoke('symphony:updateStatus', {
					contributionId: 'merged',
					progress: { completedTasks: 9 },
				});
				github.open();
				await check;

				const state = await readFile();
				expect(state.active.map((c) => c.id)).toEqual(['meanwhile']);
				expect(state.history).toHaveLength(1);
				expect(state.history[0]).toMatchObject({
					id: 'merged',
					wasMerged: true,
					tasksCompleted: 9,
				});
				expect(state.stats.totalMerged).toBe(1);
			}
		);
	});

	it('credits a contribution once when it is completed twice at the same time', async () => {
		await register('done', withPr);

		await Promise.all([
			ipc.invoke('symphony:complete', { contributionId: 'done' }),
			ipc.invoke('symphony:complete', { contributionId: 'done' }),
		]);

		const state = await readFile();
		expect(state.history).toHaveLength(1);
		expect(state.stats.totalContributions).toBe(1);
	});

	it('counts a merge once when two status checks overlap', async () => {
		await register('merged', withPr);
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				mockGitHubJson({ state: 'closed', merged: true, merged_at: '2026-01-02T00:00:00Z' })
			)
		);

		await Promise.all([
			ipc.invoke('symphony:checkPRStatuses'),
			ipc.invoke('symphony:checkPRStatuses'),
		]);

		const state = await readFile();
		expect(state.history).toHaveLength(1);
		expect(state.stats.totalMerged).toBe(1);
	});

	it('credits a pull request once when it is credited twice at the same time', async () => {
		const credit = {
			repoSlug: 'owner/repo',
			repoName: 'repo',
			issueNumber: 1,
			issueTitle: 'Issue',
			prNumber: 7,
			prUrl: withPr.draftPrUrl,
		};

		await Promise.all([
			ipc.invoke('symphony:manualCredit', credit),
			ipc.invoke('symphony:manualCredit', credit),
		]);

		expect((await readFile()).history).toHaveLength(1);
	});
});
