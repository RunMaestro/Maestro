import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TurnReaderDeps } from '../../../main/pianola/pianola-turn-reader';

const mocks = vi.hoisted(() => ({
	execFileNoThrow: vi.fn(),
	repositoryOf: vi.fn(),
	readSupervisorTargets: vi.fn(),
	readInstructions: vi.fn(),
	isEncoreFeatureEnabled: vi.fn(),
	sessionsGet: vi.fn(),
	settingsGet: vi.fn(),
	askReader: vi.fn(),
}));

vi.mock('../../../shared/encoreFeatureDefaults', () => ({
	isEncoreFeatureEnabled: mocks.isEncoreFeatureEnabled,
}));
vi.mock('../../../shared/maestro-lib/launch/exec-file', () => ({
	execFileNoThrow: mocks.execFileNoThrow,
}));
vi.mock('../../../shared/pianola/turn/git', () => ({
	repositoryOf: mocks.repositoryOf,
}));
vi.mock('../../../main/pianola/pianola-store-main', () => ({
	readSupervisorTargets: mocks.readSupervisorTargets,
	pianolaDir: () => '/tmp/pianola',
}));
vi.mock('../../../main/pianola/pianola-instructions-store', () => ({
	readInstructions: mocks.readInstructions,
}));
vi.mock('../../../main/pianola/pianola-turn-reader', () => ({
	askReader: mocks.askReader,
}));
vi.mock('../../../main/stores', () => ({
	getSettingsStore: () => ({ get: mocks.settingsGet }),
	getSessionsStore: () => ({ get: mocks.sessionsGet }),
}));
vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
	authorizeAutomaticCiFix,
	parseCiFixAuthResponse,
	resetPrWatchState,
	stewardDrivenPullRequests,
} from '../../../main/pianola/pianola-pr-watch';

const fakeReaderDeps: TurnReaderDeps = {
	choice: () => ({ mode: 'cli', provider: 'claude-code', model: 'haiku' }),
	discover: async () => [],
	environment: () => ({}),
};

afterEach(() => {
	resetPrWatchState();
	vi.clearAllMocks();
});

function setupDrivenAgent(busy = false, autoFixEnabled = true) {
	mocks.isEncoreFeatureEnabled.mockReturnValue(true);
	mocks.settingsGet.mockImplementation((key: string) =>
		key === 'pianolaAutoFixEnabled' ? autoFixEnabled : undefined
	);
	mocks.sessionsGet.mockReturnValue([{ id: 'agent-1', name: 'Maestro' }]);
	mocks.readSupervisorTargets.mockReturnValue([
		{
			id: '11111111-1111-4111-8111-111111111111',
			kind: 'watch-scope',
			enabled: true,
			drive: true,
			createdAt: 1,
			managerAgentId: 'pianola-1',
			selection: {
				label: 'Everything',
				mode: 'everything',
				excludedAgentIds: [],
				excludedGroupIds: [],
			},
		},
	]);
	mocks.repositoryOf.mockResolvedValue({ branch: 'feat/pr-watch', main: 'rc', remote: true });
	mocks.readInstructions.mockReturnValue({
		everywhere: 'Push feature branches and fix failing CI checks until the PR is green.',
		agents: {},
		groups: {},
	});
	mocks.askReader.mockResolvedValue({
		content: JSON.stringify({ allowed: true, reason: 'Unconditionally authorized.' }),
	});
	return {
		listDesktopSessions: () => ({
			supervisionVersion: 1 as const,
			complete: true,
			capturedAt: Date.now(),
			owners: [
				{
					id: 'agent-1',
					cwd: '/repo/maestro',
					groupId: null,
					parentSessionId: null,
					isPianola: false,
					remote: false,
				},
			],
			sessions: [
				{
					agentId: 'agent-1',
					tabId: 'tab-1',
					sessionId: 'agent-1',
					createdAt: 1000,
					state: busy ? 'busy' : 'idle',
					supervision: {
						lineageComplete: true,
						cwd: '/repo/maestro',
						parentSessionId: null,
						groupId: null,
						isPianola: false,
						remote: false,
						paused: false,
						busy,
						consult: false,
						ephemeral: false,
						cursorAvailable: false,
						cursor: null,
					},
				},
			],
		}),
		notifyToast: vi.fn().mockResolvedValue(true),
		executeCommand: vi.fn().mockResolvedValue({ accepted: true }),
	};
}

describe('pianola-pr-watch', () => {
	it('parses strict JSON verdicts and fails closed when reader is absent, errors, or rejects', async () => {
		expect(parseCiFixAuthResponse('{"allowed":true,"reason":"ok"}')).toBe(true);
		expect(parseCiFixAuthResponse('prefix {"allowed":false,"reason":"conditional"} suffix')).toBe(
			false
		);
		expect(parseCiFixAuthResponse('not json')).toBeNull();
		expect(parseCiFixAuthResponse('{"allowed":"yes","reason":"bad type"}')).toBeNull();

		// No reader deps -> fail closed.
		await expect(authorizeAutomaticCiFix(['Fix failing CI checks.'], null)).resolves.toBe(false);
		expect(mocks.askReader).not.toHaveBeenCalled();

		// Reader returns null -> fail closed and does not poison cache.
		mocks.askReader.mockResolvedValueOnce(null);
		await expect(authorizeAutomaticCiFix(['Fix failing CI checks.'], fakeReaderDeps)).resolves.toBe(
			false
		);
		expect(mocks.askReader).toHaveBeenCalledTimes(1);

		// Subsequent valid verdict is cached by SHA-256 of the ordered instruction layers.
		mocks.askReader.mockResolvedValueOnce({
			content: JSON.stringify({ allowed: true, reason: 'explicitly authorized' }),
		});
		await expect(authorizeAutomaticCiFix(['Fix failing CI checks.'], fakeReaderDeps)).resolves.toBe(
			true
		);
		await expect(authorizeAutomaticCiFix(['Fix failing CI checks.'], fakeReaderDeps)).resolves.toBe(
			true
		);
		expect(mocks.askReader).toHaveBeenCalledTimes(2);

		// Changing the ordered layers (e.g. adding an agent-specific prohibition) invalidates the cache.
		mocks.askReader.mockResolvedValueOnce({
			content: JSON.stringify({ allowed: false, reason: 'agent layer prohibits CI repair' }),
		});
		await expect(
			authorizeAutomaticCiFix(['Fix failing CI checks.', 'Do not fix failing CI.'], fakeReaderDeps)
		).resolves.toBe(false);
		expect(mocks.askReader).toHaveBeenCalledTimes(3);
	});

	it('requires BOTH pianolaAutoFixEnabled and semantic reader approval for background dispatch', async () => {
		const failingStdout = JSON.stringify({
			number: 2510,
			url: 'https://github.com/RunMaestro/Maestro/pull/2510',
			state: 'OPEN',
			headRefOid: 'aaa111',
			mergeStateStatus: 'UNSTABLE',
			statusCheckRollup: [{ name: 'test-ubuntu', status: 'COMPLETED', conclusion: 'FAILURE' }],
		});
		mocks.execFileNoThrow.mockResolvedValue({ exitCode: 0, stdout: failingStdout, stderr: '' });

		// 1. Auto-fix setting disabled -> never calls reader and never dispatches in background.
		const nativeDisabled = setupDrivenAgent(false, false);
		const blockedBySetting = await stewardDrivenPullRequests(nativeDisabled, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		expect(blockedBySetting.dispatchedFixes).toEqual([]);
		expect(mocks.askReader).not.toHaveBeenCalled();
		expect(nativeDisabled.executeCommand).not.toHaveBeenCalled();

		// 2. Auto-fix setting enabled, but reader rejects (e.g. conditional/prohibited instructions) -> blocked.
		const nativeDenied = setupDrivenAgent(false, true);
		mocks.askReader.mockResolvedValueOnce({
			content: JSON.stringify({ allowed: false, reason: 'conditional approval' }),
		});
		const blockedByReader = await stewardDrivenPullRequests(nativeDenied, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		expect(blockedByReader.dispatchedFixes).toEqual([]);
		expect(nativeDenied.executeCommand).not.toHaveBeenCalled();

		// 3. Auto-fix setting enabled, but no reader configured -> fails closed.
		const blockedNoReader = await stewardDrivenPullRequests(nativeDenied, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: null,
		});
		expect(blockedNoReader.dispatchedFixes).toEqual([]);
		expect(nativeDenied.executeCommand).not.toHaveBeenCalled();

		// 4. Explicit owner manual click (--fix / Fix failing CI button) works even when background auto-fix is off.
		const manual = await stewardDrivenPullRequests(nativeDisabled, { dispatchFixes: true });
		expect(manual.dispatchedFixes).toHaveLength(1);
		expect(nativeDisabled.executeCommand).toHaveBeenCalledTimes(1);
	});

	it('aborts background repair if instructions change while awaiting semantic reader approval', async () => {
		const native = setupDrivenAgent(false, true);
		mocks.execFileNoThrow.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2519,
				url: 'https://github.com/RunMaestro/Maestro/pull/2519',
				state: 'OPEN',
				headRefOid: 'race123',
				mergeStateStatus: 'UNSTABLE',
				statusCheckRollup: [{ name: 'test-ubuntu', status: 'COMPLETED', conclusion: 'FAILURE' }],
			}),
			stderr: '',
		});
		// Simulate the owner revoking CI fix instructions while askReader is in flight.
		mocks.askReader.mockImplementationOnce(async () => {
			mocks.readInstructions.mockReturnValue({
				everywhere: 'Do not fix failing CI automatically.',
				agents: {},
				groups: {},
			});
			return {
				content: JSON.stringify({ allowed: true, reason: 'approved earlier layers' }),
			};
		});

		const res = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		expect(res.dispatchedFixes).toEqual([]);
		expect(native.executeCommand).not.toHaveBeenCalled();
	});

	it('emits one deduped ready-to-merge green notice only for non-draft mergeable PRs', async () => {
		const native = setupDrivenAgent(false);
		mocks.execFileNoThrow.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2504,
				url: 'https://github.com/RunMaestro/Maestro/pull/2504',
				state: 'OPEN',
				isDraft: false,
				headRefOid: 'sha-green-1',
				mergeStateStatus: 'CLEAN',
				statusCheckRollup: [
					{ name: 'test-ubuntu', status: 'COMPLETED', conclusion: 'SUCCESS' },
					{ name: 'test-windows', status: 'COMPLETED', conclusion: 'SUCCESS' },
				],
			}),
			stderr: '',
		});

		const first = await stewardDrivenPullRequests(native);
		expect(first.prs).toHaveLength(1);
		expect(first.prs[0].readyToMerge).toBe(true);
		expect(native.notifyToast).toHaveBeenCalledTimes(1);

		// Second pass on same green commit does not spam duplicate toasts.
		await stewardDrivenPullRequests(native);
		expect(native.notifyToast).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ label: 'BLOCKED', mergeStateStatus: 'BLOCKED', isDraft: false },
		{ label: 'BEHIND', mergeStateStatus: 'BEHIND', isDraft: false },
		{ label: 'DRAFT', mergeStateStatus: 'DRAFT', isDraft: false },
		{ label: 'UNKNOWN', mergeStateStatus: 'UNKNOWN', isDraft: false },
		{ label: 'missing mergeStateStatus', mergeStateStatus: undefined, isDraft: false },
		{ label: 'draft PR with CLEAN state', mergeStateStatus: 'CLEAN', isDraft: true },
	])('does not mark $label PRs as ready to merge', async ({ mergeStateStatus, isDraft }) => {
		const native = setupDrivenAgent(false);
		mocks.execFileNoThrow.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2511,
				url: 'https://github.com/RunMaestro/Maestro/pull/2511',
				state: 'OPEN',
				isDraft,
				...(mergeStateStatus !== undefined ? { mergeStateStatus } : {}),
				statusCheckRollup: [{ name: 'test-ubuntu', status: 'COMPLETED', conclusion: 'SUCCESS' }],
			}),
			stderr: '',
		});

		const res = await stewardDrivenPullRequests(native);
		expect(res.prs).toHaveLength(1);
		expect(res.prs[0].readyToMerge).toBe(false);
		expect(native.notifyToast).not.toHaveBeenCalled();
	});

	it('re-checks per-PR scope ownership after async gh calls before dispatching', async () => {
		const native = setupDrivenAgent(false);
		const initialTargets = mocks.readSupervisorTargets();
		// While gh runs, agent-1 is excluded from the everything scope while another scope stays active.
		const updatedTargets = [
			{
				...initialTargets[0],
				selection: {
					...initialTargets[0].selection,
					excludedAgentIds: ['agent-1'],
				},
			},
			{
				id: '22222222-2222-4222-8222-222222222222',
				kind: 'watch-scope',
				enabled: true,
				drive: true,
				createdAt: 2,
				managerAgentId: 'pianola-1',
				selection: {
					label: 'Other agent',
					mode: 'explicit',
					agentIds: ['agent-other'],
					groupIds: [],
				},
			},
		];
		mocks.readSupervisorTargets
			.mockReturnValueOnce(initialTargets)
			.mockReturnValueOnce(updatedTargets);
		mocks.execFileNoThrow.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2512,
				url: 'https://github.com/RunMaestro/Maestro/pull/2512',
				state: 'OPEN',
				headRefOid: 'bbb222',
				mergeStateStatus: 'UNSTABLE',
				statusCheckRollup: [{ name: 'test-windows', status: 'COMPLETED', conclusion: 'FAILURE' }],
			}),
			stderr: '',
		});

		const res = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		expect(res.dispatchedFixes).toEqual([]);
		expect(native.executeCommand).not.toHaveBeenCalled();
	});

	it('dispatches fixes for new commits, post-recovery regressions, and manual --fix retries', async () => {
		const native = setupDrivenAgent(false);
		const failingPr = (headRefOid: string, detailsUrl: string) => ({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2505,
				url: 'https://github.com/RunMaestro/Maestro/pull/2505',
				state: 'OPEN',
				headRefOid,
				mergeStateStatus: 'UNSTABLE',
				statusCheckRollup: [
					{ name: 'test-ubuntu', status: 'COMPLETED', conclusion: 'SUCCESS' },
					{
						name: 'test-windows',
						status: 'COMPLETED',
						conclusion: 'FAILURE',
						detailsUrl,
					},
				],
			}),
			stderr: '',
		});

		mocks.execFileNoThrow.mockResolvedValue(failingPr('commit-1', 'https://ci/run/1'));
		const first = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		expect(first.dispatchedFixes).toEqual([
			{ agentId: 'agent-1', tabId: 'tab-1', prNumber: 2505, checks: ['test-windows'] },
		]);
		expect(native.executeCommand).toHaveBeenCalledTimes(1);

		// Same commit + same check run is deduped during background poll.
		const dup = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		expect(dup.dispatchedFixes).toEqual([]);
		expect(native.executeCommand).toHaveBeenCalledTimes(1);

		// Explicit manual --fix retry bypasses background dedupe and starts a new attempt.
		const manual = await stewardDrivenPullRequests(native, { dispatchFixes: true });
		expect(manual.dispatchedFixes).toHaveLength(1);
		expect(native.executeCommand).toHaveBeenCalledTimes(2);

		// New commit failing the same check name is dispatched automatically.
		mocks.execFileNoThrow.mockResolvedValue(failingPr('commit-2', 'https://ci/run/2'));
		const nextCommit = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		expect(nextCommit.dispatchedFixes).toHaveLength(1);
		expect(native.executeCommand).toHaveBeenCalledTimes(3);

		// After CI recovers, a later regression on the same check name is dispatched again.
		mocks.execFileNoThrow.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2505,
				url: 'https://github.com/RunMaestro/Maestro/pull/2505',
				state: 'OPEN',
				isDraft: false,
				headRefOid: 'commit-2',
				mergeStateStatus: 'CLEAN',
				statusCheckRollup: [{ name: 'test-windows', status: 'COMPLETED', conclusion: 'SUCCESS' }],
			}),
			stderr: '',
		});
		await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});

		mocks.execFileNoThrow.mockResolvedValue(failingPr('commit-2', 'https://ci/run/2'));
		const regressed = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		expect(regressed.dispatchedFixes).toHaveLength(1);
		expect(native.executeCommand).toHaveBeenCalledTimes(4);
	});

	it('releases ready-to-merge reservation if toast delivery returns false, and keeps failure signature on uncertain throw', async () => {
		const native = setupDrivenAgent(false);
		native.notifyToast.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		mocks.execFileNoThrow.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2515,
				url: 'https://github.com/RunMaestro/Maestro/pull/2515',
				state: 'OPEN',
				isDraft: false,
				headRefOid: 'sha-toast',
				mergeStateStatus: 'CLEAN',
				statusCheckRollup: [{ name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }],
			}),
			stderr: '',
		});

		await stewardDrivenPullRequests(native);
		await Promise.resolve();
		await stewardDrivenPullRequests(native);
		expect(native.notifyToast).toHaveBeenCalledTimes(2);

		// Uncertain executeCommand throw keeps failureSig so background poll does not duplicate-send.
		native.executeCommand.mockRejectedValueOnce(new Error('Renderer delivery outcome unknown'));
		mocks.execFileNoThrow.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2516,
				url: 'https://github.com/RunMaestro/Maestro/pull/2516',
				state: 'OPEN',
				headRefOid: 'sha-fail',
				mergeStateStatus: 'UNSTABLE',
				statusCheckRollup: [{ name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }],
			}),
			stderr: '',
		});

		await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		expect(native.executeCommand).toHaveBeenCalledTimes(1);
	});

	it('never dispatches CI fixes while the owning agent tab is busy', async () => {
		const native = setupDrivenAgent(true);
		mocks.execFileNoThrow.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2506,
				url: 'https://github.com/RunMaestro/Maestro/pull/2506',
				state: 'OPEN',
				statusCheckRollup: [{ name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }],
			}),
			stderr: '',
		});

		const res = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		expect(res.dispatchedFixes).toEqual([]);
		expect(res.skippedFixes).toEqual([{ prNumber: 2506, reason: 'agent tab is currently busy' }]);
		expect(native.executeCommand).not.toHaveBeenCalled();
	});

	it('records skip reasons when executeCommand refuses or throws (and keeps failure signature on throw)', async () => {
		const native = setupDrivenAgent(false);
		mocks.execFileNoThrow.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2515,
				url: 'https://github.com/RunMaestro/Maestro/pull/2515',
				state: 'OPEN',
				headRefOid: 'ccc333',
				statusCheckRollup: [{ name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }],
			}),
			stderr: '',
		});

		// Refused dispatch -> skipped with explicit reason
		native.executeCommand.mockResolvedValueOnce({ accepted: false });
		const refused = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		expect(refused.dispatchedFixes).toEqual([]);
		expect(refused.skippedFixes).toEqual([
			{ prNumber: 2515, reason: 'agent tab refused the CI fix prompt' },
		]);

		// Thrown dispatch -> skipped as uncertain delivery AND retains failureSig so next background poll does not resend
		native.executeCommand.mockRejectedValueOnce(new Error('ipc timeout'));
		const thrown = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		expect(thrown.dispatchedFixes).toEqual([]);
		expect(thrown.skippedFixes?.[0]).toMatchObject({
			prNumber: 2515,
			reason: expect.stringMatching(/delivery outcome uncertain.*ipc timeout/i),
		});

		const afterThrow = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
			readerDeps: fakeReaderDeps,
		});
		expect(afterThrow.dispatchedFixes).toEqual([]);
		expect(afterThrow.skippedFixes).toEqual([
			{ prNumber: 2515, reason: 'fix already dispatched for this failure' },
		]);
		expect(native.executeCommand).toHaveBeenCalledTimes(2);
	});

	it('reports skipped reason when a failing PR tab is paused or outside active driving scopes', async () => {
		const native = setupDrivenAgent(false);
		const initialSnapshot = native.listDesktopSessions();
		let calls = 0;
		native.listDesktopSessions = () => {
			calls += 1;
			if (calls === 1) return initialSnapshot;
			return {
				...initialSnapshot,
				sessions: initialSnapshot.sessions.map((entry) => ({
					...entry,
					supervision: { ...entry.supervision, paused: true },
				})),
			};
		};
		mocks.execFileNoThrow.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2516,
				url: 'https://github.com/RunMaestro/Maestro/pull/2516',
				state: 'OPEN',
				statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }],
			}),
			stderr: '',
		});

		const res = await stewardDrivenPullRequests(native, { dispatchFixes: true });
		expect(res.dispatchedFixes).toEqual([]);
		expect(res.skippedFixes).toEqual([
			{ prNumber: 2516, reason: 'agent tab is paused or outside active driving scopes' },
		]);
	});
});
