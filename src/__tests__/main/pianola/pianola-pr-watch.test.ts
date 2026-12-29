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
	it('recognizes instructions authorizing CI fix dispatch', () => {
		expect(instructionsAuthorizeCiFix('Fix failing CI checks until the PR is green.')).toBe(true);
		expect(instructionsAuthorizeCiFix('Fix any failed tests and push.')).toBe(true);
		expect(instructionsAuthorizeCiFix('Ask me before everything.')).toBe(false);
	});

	it('emits one deduped ready-to-merge green notice when all CI checks pass', async () => {
		const native = setupDrivenAgent(false);
		mocks.execFileNoThrow.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2504,
				url: 'https://github.com/RunMaestro/Maestro/pull/2504',
				state: 'OPEN',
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

		// Second pass on same PR does not spam duplicate toasts
		await stewardDrivenPullRequests(native);
		expect(native.notifyToast).toHaveBeenCalledTimes(1);
	});

	it('dispatches a deduped CI fix prompt into an idle owning tab when checks fail', async () => {
		const native = setupDrivenAgent(false);
		mocks.execFileNoThrow.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({
				number: 2505,
				url: 'https://github.com/RunMaestro/Maestro/pull/2505',
				state: 'OPEN',
				mergeStateStatus: 'UNSTABLE',
				statusCheckRollup: [
					{ name: 'test-ubuntu', status: 'COMPLETED', conclusion: 'SUCCESS' },
					{ name: 'test-windows', status: 'COMPLETED', conclusion: 'FAILURE' },
				],
			}),
			stderr: '',
		});

		const first = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
		});
		expect(first.dispatchedFixes).toEqual([
			{ agentId: 'agent-1', tabId: 'tab-1', prNumber: 2505, checks: ['test-windows'] },
		]);
		expect(native.executeCommand).toHaveBeenCalledTimes(1);

		// Same failing check signature is not re-dispatched in a loop
		const second = await stewardDrivenPullRequests(native, {
			dispatchFixes: true,
			onlyIfAuthorized: true,
		});
		expect(second.dispatchedFixes).toEqual([]);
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
