/**
 * Tests for src/main/agents/antigravity-usage-sampler.ts
 *
 * What each agy answer means for the account, which binary is asked, and what a
 * failed sample is allowed to overwrite.
 */

import * as fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeStore } from '../../helpers/mockElectronStore';

const { execMock, checkPathMock } = vi.hoisted(() => ({
	execMock: vi.fn(),
	checkPathMock: vi.fn(),
}));

vi.mock('../../../main/utils/execFile', () => ({ execFileNoThrow: execMock }));
vi.mock('../../../shared/maestro-lib/launch/path-prober', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/maestro-lib/launch/path-prober')>()),
	checkCustomPath: checkPathMock,
}));
vi.mock('../../../main/utils/logger', () => ({
	logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock('electron-store', async () => {
	const { createElectronStoreMock } = await import('../../helpers/mockElectronStore');
	return createElectronStoreMock();
});
vi.mock('os', async () => {
	const { createMockOsWithHomedir } = await import('../../helpers/mockElectronStore');
	return createMockOsWithHomedir(() => vi.importActual<typeof import('os')>('os'));
});

import {
	runAntigravityUsageSampling,
	type AntigravityUsageSamplingDeps,
} from '../../../main/agents/antigravity-usage-sampler';
import {
	getRetainedAntigravityUsageSnapshots,
	__resetForTests as resetStore,
} from '../../../main/stores/antigravityUsageStore';

const ACCOUNT_KEY = '/Users/test/.gemini/antigravity-cli';
const DETECTED = { id: 'antigravity', command: 'agy', path: '/usr/local/bin/agy', available: true };

const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 });
const usageAnswer = (remaining: number) =>
	ok(
		JSON.stringify({
			status: 'SUCCESS',
			command: {
				name: 'usage',
				data: {
					groups: [
						{
							name: 'Gemini Models',
							buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: remaining }],
						},
					],
				},
			},
		})
	);

function answer(usage: unknown, version = 'agy 1.6.4') {
	execMock.mockImplementation(async (_command: string, args: string[]) =>
		args[0] === '--version' ? ok(version) : usage
	);
}

function deps(
	options: { agent?: unknown; sessions?: unknown[] } = {}
): AntigravityUsageSamplingDeps {
	return {
		sessionsStore: makeFakeStore({ sessions: options.sessions ?? [] }),
		agentConfigsStore: makeFakeStore({ configs: {} }),
		agentDetector: { getAgent: vi.fn().mockResolvedValue(options.agent ?? DETECTED) },
	} as unknown as AntigravityUsageSamplingDeps;
}

const stored = () => getRetainedAntigravityUsageSnapshots()[ACCOUNT_KEY];

describe('runAntigravityUsageSampling', () => {
	let statSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		resetStore();
		execMock.mockReset();
		checkPathMock.mockReset();
		statSpy = vi
			.spyOn(fs.promises, 'stat')
			.mockResolvedValue({ isDirectory: () => true } as unknown as fs.Stats);
	});

	afterEach(() => {
		statSpy.mockRestore();
	});

	it('stores the quota of the one account on this computer', async () => {
		answer(usageAnswer(0.25));
		await runAntigravityUsageSampling(deps());

		expect(execMock).toHaveBeenLastCalledWith(
			'/usr/local/bin/agy',
			['usage', '--json'],
			'/Users/test',
			expect.objectContaining({ timeout: expect.any(Number) })
		);
		expect(stored()).toMatchObject({
			accountKey: ACCOUNT_KEY,
			authState: 'authenticated',
			windows: [{ label: 'Gemini (5h)', percent: 75 }],
		});
	});

	it('never starts agy when it has not run on this computer', async () => {
		statSpy.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
		await runAntigravityUsageSampling(deps());
		expect(execMock).not.toHaveBeenCalled();
	});

	it('does not ask an agy that would take `usage` for a prompt', async () => {
		answer(usageAnswer(1), 'agy 1.5.21');
		await runAntigravityUsageSampling(deps());

		expect(execMock).toHaveBeenCalledTimes(1);
		expect(stored()).toMatchObject({
			authState: 'error',
			error: expect.stringContaining('agy update'),
		});
	});

	it('keeps the last windows when the account signs out, so the tab can offer the login', async () => {
		answer(usageAnswer(0.5));
		await runAntigravityUsageSampling(deps());
		answer({
			stdout: '',
			stderr: 'Error: Please sign in to view account usage.',
			exitCode: 1,
		});
		await runAntigravityUsageSampling(deps());

		expect(stored()).toMatchObject({
			authState: 'unauthenticated',
			windows: [{ label: 'Gemini (5h)', percent: 50 }],
		});
	});

	it('leaves the last good sample alone when agy fails for another reason', async () => {
		answer(usageAnswer(0.5));
		await runAntigravityUsageSampling(deps());
		const good = stored();
		answer({ stdout: '', stderr: 'ETIMEDOUT', exitCode: 'ETIMEDOUT' });
		await runAntigravityUsageSampling(deps());

		expect(stored()).toEqual(good);
	});

	it("falls back to a local agent's own agy, never an SSH agent's", async () => {
		checkPathMock.mockImplementation(async (path: string) => ({ exists: true, path }));
		answer(usageAnswer(1));
		const agent = { ...DETECTED, available: false, path: undefined };
		const ssh = {
			id: 'r',
			toolType: 'antigravity',
			customPath: '/remote/agy',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'host' },
		};
		await runAntigravityUsageSampling(deps({ agent, sessions: [ssh] }));
		expect(execMock).not.toHaveBeenCalled();

		const local = { id: 'l', toolType: 'antigravity', customPath: '/opt/agy' };
		await runAntigravityUsageSampling(deps({ agent, sessions: [ssh, local] }));
		expect(execMock).toHaveBeenLastCalledWith(
			'/opt/agy',
			['usage', '--json'],
			expect.anything(),
			expect.anything()
		);
	});
});
