import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	execFileNoThrow: vi.fn(),
	repositoryOf: vi.fn(),
	readSupervisorTargets: vi.fn(),
	readInstructions: vi.fn(),
	isEncoreFeatureEnabled: vi.fn(),
	sessionsGet: vi.fn(),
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
vi.mock('../../../main/stores', () => ({
	getSettingsStore: () => ({}),
	getSessionsStore: () => ({ get: mocks.sessionsGet }),
}));
vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
	instructionsAuthorizeCiFix,
	resetPrWatchState,
	stewardDrivenPullRequests,
} from '../../../main/pianola/pianola-pr-watch';
import { PIANOLA_INSTRUCTION_PRESETS } from '../../../shared/pianola/turn/instructions';

afterEach(() => {
	resetPrWatchState();
	vi.clearAllMocks();
});

function setupDrivenAgent(busy = false) {
	mocks.isEncoreFeatureEnabled.mockReturnValue(true);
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
		everywhere: 'Fix failing CI checks until the PR is green.',
		agents: {},
		groups: {},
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
		notifyToast: vi.fn(),
		executeCommand: vi.fn().mockResolvedValue({ accepted: true }),
	};
}

describe('pianola-pr-watch', () => {
	it('recognizes unconditional CI fix authorization and rejects prohibitions, conditions, and overrides', () => {
		expect(instructionsAuthorizeCiFix('Fix failing CI checks until the PR is green.')).toBe(true);
		expect(instructionsAuthorizeCiFix('Fix any failed tests and push.')).toBe(true);
		expect(
			instructionsAuthorizeCiFix('Never force-push to main. Fix failing CI checks and push.')
		).toBe(true);

		// Prohibitions and non-authorizing waits must never grant repair permission.
		expect(instructionsAuthorizeCiFix('Do not fix failing CI checks.')).toBe(false);
		expect(instructionsAuthorizeCiFix("Don't fix failed tests automatically.")).toBe(false);
		expect(instructionsAuthorizeCiFix('Never fix failing CI.')).toBe(false);
		expect(instructionsAuthorizeCiFix('Ask me before fixing failing CI checks.')).toBe(false);
		expect(instructionsAuthorizeCiFix('Wait until all checks pass.')).toBe(false);
		expect(instructionsAuthorizeCiFix('Do not merge until all checks pass.')).toBe(false);
		expect(instructionsAuthorizeCiFix('Ask me before everything.')).toBe(false);

		// Conditional repair rules and conflicting push/edit bans must fail closed.
		expect(instructionsAuthorizeCiFix('Fix failing CI checks only if I ask first.')).toBe(false);
		expect(instructionsAuthorizeCiFix('Fix failing CI checks unless it touches auth.')).toBe(false);
		expect(instructionsAuthorizeCiFix('Fix failing CI checks for lint only.')).toBe(false);
		expect(instructionsAuthorizeCiFix('Fix failing CI checks, except on release branches.')).toBe(
			false
		);
		expect(instructionsAuthorizeCiFix('Fix failing CI checks, but ask me first.')).toBe(false);
		expect(instructionsAuthorizeCiFix('If tests are flaky, fix failing CI checks.')).toBe(false);
		expect(instructionsAuthorizeCiFix('Before fixing failing CI, ask me.')).toBe(false);
		expect(instructionsAuthorizeCiFix('Must not fix failing CI checks.')).toBe(false);
		expect(instructionsAuthorizeCiFix('No automatic CI fixes.')).toBe(false);
		expect(instructionsAuthorizeCiFix('Fix failing CI checks. Do not push branches.')).toBe(false);
		expect(instructionsAuthorizeCiFix('Fix failing CI checks. Ask me before editing files.')).toBe(
			false
		);

		// All 5 built-in presets match expected authorization.
		const presetById = Object.fromEntries(PIANOLA_INSTRUCTION_PRESETS.map((p) => [p.id, p]));
		expect(instructionsAuthorizeCiFix(presetById['ship-it'].text)).toBe(true);
		expect(instructionsAuthorizeCiFix(presetById.overnight.text)).toBe(true);
		expect(instructionsAuthorizeCiFix(presetById.balanced.text)).toBe(false);
		expect(instructionsAuthorizeCiFix(presetById.cautious.text)).toBe(false);
		expect(instructionsAuthorizeCiFix(presetById['read-only'].text)).toBe(false);

		// Agent-specific overrides (later layer wins, including conditional restrictions and blanket stops).
		expect(
			instructionsAuthorizeCiFix([
				presetById['ship-it'].text,
				'Fix failing CI checks only if I approve.',
			])
		).toBe(false);
		expect(instructionsAuthorizeCiFix([presetById['ship-it'].text, 'Ask me first.'])).toBe(false);
		expect(instructionsAuthorizeCiFix([presetById['ship-it'].text, 'Read-only.'])).toBe(false);
		expect(
			instructionsAuthorizeCiFix([
				'Push feature branches and fix failing CI checks until the PR is green.',
				'Do not fix failing CI.',
			])
		).toBe(false);
		expect(
			instructionsAuthorizeCiFix([
				'Push feature branches and fix failing CI checks until the PR is green.',
				'Ask me before pushing branches.',
			])
		).toBe(false);
		expect(
			instructionsAuthorizeCiFix(['Ask me before pushing branches.', 'Fix failing CI checks.'])
		).toBe(false);
		expect(
			instructionsAuthorizeCiFix([
				'Ask me before pushing branches.',
				'Push feature branches and fix failing CI checks.',
			])
		).toBe(true);

		// Saved reading conditions (non-goal conditions) and asks also block automatic repairs.
		expect(
			instructionsAuthorizeCiFix(
				['Fix failing CI checks.'],
				[
					{
						allows: [
							{
								what: 'Fix failing CI checks',
								quote: 'Fix failing CI checks.',
								condition: 'only when build is flaky',
							},
						],
						asks: [],
					},
				]
			)
		).toBe(false);
	});

	it('respects agent-specific instruction overrides during background polling', async () => {
		const native = setupDrivenAgent(false);
		mocks.readInstructions.mockReturnValue({
			everywhere: 'Push feature branches and fix failing CI checks until the PR is green.',
			agents: { 'agent-1': 'Do not fix failing CI.' },
			groups: {},
		});
		mocks.execFileNoThrow.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2510,
				url: 'https://github.com/RunMaestro/Maestro/pull/2510',
				state: 'OPEN',
				headRefOid: 'aaa111',
				mergeStateStatus: 'UNSTABLE',
				statusCheckRollup: [{ name: 'test-ubuntu', status: 'COMPLETED', conclusion: 'FAILURE' }],
			}),
			stderr: '',
		});

		const res = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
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

		// Second pass on same green commit does not spam duplicate toasts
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
		});
		expect(first.dispatchedFixes).toEqual([
			{ agentId: 'agent-1', tabId: 'tab-1', prNumber: 2505, checks: ['test-windows'] },
		]);
		expect(native.executeCommand).toHaveBeenCalledTimes(1);

		// Same commit + same check run is deduped during background poll.
		const dup = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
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
		await stewardDrivenPullRequests(native, { dispatchFixes: true, onlyIfAuthorized: true });

		mocks.execFileNoThrow.mockResolvedValue(failingPr('commit-2', 'https://ci/run/2'));
		const regressed = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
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

		await stewardDrivenPullRequests(native, { dispatchFixes: true, onlyIfAuthorized: true });
		await stewardDrivenPullRequests(native, { dispatchFixes: true, onlyIfAuthorized: true });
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
		});
		expect(res.dispatchedFixes).toEqual([]);
		expect(native.executeCommand).not.toHaveBeenCalled();
	});
});
