/**
 * Tests for the verify-command runner. The local cases run real processes: the
 * contract is about exit codes, process trees and output, which a mocked spawn
 * cannot show. They need a POSIX shell, so Windows skips them; the SSH cases
 * drive a stand-in for the ssh client.
 *
 * @file src/main/utils/goal-verify-runner.ts
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/runtime/getShellPath', () => ({
	getShellPath: async () => process.env.PATH ?? '',
	peekShellPath: () => null,
}));

const mockWrap = vi.hoisted(() => vi.fn());
vi.mock('../../../main/utils/ssh-spawn-wrapper', () => ({
	wrapSpawnWithSsh: (...args: unknown[]) => mockWrap(...args),
	sshUnresolvedRemoteMessage: () => 'the configured remote could not be resolved',
}));

const mockSignalRemote = vi.hoisted(() => vi.fn());
vi.mock('../../../main/utils/ssh-remote-signal', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/utils/ssh-remote-signal')>()),
	signalRemoteAgent: (...args: unknown[]) => mockSignalRemote(...args),
}));

import {
	cancelAllGoalVerify,
	cancelGoalVerify,
	runGoalVerify,
	type GoalVerifyRequest,
} from '../../../main/utils/goal-verify-runner';

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe.skipIf(process.platform === 'win32')('runGoalVerify', () => {
	let dir: string;
	let nextId = 0;

	const request = (command: string, extra: Partial<GoalVerifyRequest> = {}): GoalVerifyRequest => ({
		id: `check-${nextId++}`,
		command,
		toolType: 'claude-code',
		cwd: dir,
		sshStore: { getSshRemotes: () => [] },
		...extra,
	});
	const readPid = async (name: string): Promise<number> => {
		const file = path.join(dir, name);
		await vi.waitFor(() => expect(fs.readFileSync(file, 'utf8').trim()).not.toBe(''), {
			timeout: 5000,
		});
		return Number(fs.readFileSync(file, 'utf8'));
	};

	beforeEach(() => {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-verify-')));
		mockWrap.mockReset();
		mockSignalRemote.mockReset();
	});
	afterEach(() => {
		cancelAllGoalVerify();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('passes only on exit code 0, in the working directory', async () => {
		const result = await runGoalVerify(request('pwd'));
		expect(result).toMatchObject({ status: 'passed', exitCode: 0, output: dir, fingerprint: '' });
	});

	it('reports a nonzero exit with stdout and stderr together', async () => {
		const result = await runGoalVerify(request('echo out; echo err >&2; exit 3'));
		expect(result).toMatchObject({ status: 'failed', exitCode: 3 });
		expect(result?.output.split('\n').sort()).toEqual(['err', 'out']);
	});

	it('stops at the first failure in an && chain', async () => {
		const result = await runGoalVerify(request('echo one && false && echo two'));
		expect(result).toMatchObject({ status: 'failed', exitCode: 1, output: 'one' });
	});

	it('gives two runs of one failure the same fingerprint, and another failure a new one', async () => {
		const failing = 'echo "FAIL a.test"; echo "Duration ${RANDOM}ms"; exit 1';
		const bash = (script: string) => request(`bash -c '${script}'`);
		const first = await runGoalVerify(bash(failing));
		const second = await runGoalVerify(bash(failing));
		const other = await runGoalVerify(bash('echo "FAIL b.test"; exit 1'));
		expect(second?.fingerprint).toBe(first?.fingerprint);
		expect(other?.fingerprint).not.toBe(first?.fingerprint);
	});

	it("runs with the agent's own environment over the global one", async () => {
		const result = await runGoalVerify(
			request('echo "$A $B"', {
				globalShellEnvVars: { A: 'global', B: 'global' },
				customEnvVars: { B: 'agent' },
			})
		);
		expect(result?.output).toBe('global agent');
	});

	it("falls back to the provider's environment, as the agent's own turns do", async () => {
		const providerEnvVars = { A: 'provider' };
		const fallback = await runGoalVerify(request('echo "$A"', { providerEnvVars }));
		expect(fallback?.output).toBe('provider');
		const replaced = await runGoalVerify(
			request('echo "[$A] $B"', { providerEnvVars, customEnvVars: { B: 'agent' } })
		);
		expect(replaced?.output).toBe('[] agent');
	});

	it('is a failure, not an error, when the directory is gone', async () => {
		const result = await runGoalVerify(request('true', { cwd: path.join(dir, 'nope') }));
		expect(result).toMatchObject({ status: 'spawn-error', exitCode: null });
		expect(result?.error).toContain('does not exist');
	});

	it('kills the whole process tree on timeout', async () => {
		const running = runGoalVerify(
			request('sleep 60 & echo $! > child.pid; wait', { timeoutMs: 400 })
		);
		const child = await readPid('child.pid');
		expect(await running).toMatchObject({ status: 'timeout', exitCode: null });
		await vi.waitFor(() => expect(alive(child)).toBe(false));
	});

	it('kills the whole process tree on cancel and reports no result', async () => {
		const check = request('sleep 60 & echo $! > child.pid; wait');
		const running = runGoalVerify(check);
		const child = await readPid('child.pid');
		expect(cancelGoalVerify(check.id)).toBe(true);
		expect(await running).toBeNull();
		await vi.waitFor(() => expect(alive(child)).toBe(false));
		expect(cancelGoalVerify(check.id)).toBe(false);
	});

	it('honors a cancel that arrives before the command starts', async () => {
		const check = request('touch started');
		const running = runGoalVerify(check);
		cancelGoalVerify(check.id);
		expect(await running).toBeNull();
		expect(fs.existsSync(path.join(dir, 'started'))).toBe(false);
	});

	it('finishes when a passing command leaves a process behind, and cleans it up', async () => {
		const result = await runGoalVerify(request('sleep 60 & echo $! > child.pid; exit 0'));
		expect(result).toMatchObject({ status: 'passed', exitCode: 0 });
		const child = await readPid('child.pid');
		await vi.waitFor(() => expect(alive(child)).toBe(false));
	});

	describe('for an SSH agent', () => {
		const sshConfig = { enabled: true, remoteId: 'r1' };
		const remote = { id: 'r1', name: 'Build box', host: 'build' };
		/** Stand in for the ssh client with a local shell that reads the same script. */
		const viaStandIn = (script: string) =>
			mockWrap.mockResolvedValue({
				command: '/bin/bash',
				args: ['-s'],
				cwd: dir,
				sshStdinScript: script,
				sshRemoteUsed: remote,
			});

		it('hands the command to the remote over stdin, in the remote directory', async () => {
			viaStandIn('echo from remote; exit 4');
			const result = await runGoalVerify(
				request('npm test', { sshConfig, cwd: '/srv/app', customEnvVars: { CI: '1' } })
			);
			expect(mockWrap.mock.calls[0][0]).toEqual({
				command: 'bash',
				args: ['-c', 'npm test'],
				cwd: '/srv/app',
				customEnvVars: { CI: '1' },
				viaStdin: true,
			});
			expect(result).toMatchObject({ status: 'failed', exitCode: 4, output: 'from remote' });
		});

		it('never runs here when the remote cannot be resolved', async () => {
			mockWrap.mockResolvedValue({ command: 'bash', args: [], cwd: dir, sshRemoteUsed: null });
			const result = await runGoalVerify(request('touch ran-locally', { sshConfig }));
			expect(result).toMatchObject({
				status: 'spawn-error',
				error: expect.stringContaining('could not be resolved'),
			});
			expect(fs.existsSync(path.join(dir, 'ran-locally'))).toBe(false);
		});

		it('reports an unreachable host as a check that could not run', async () => {
			viaStandIn('echo "Connection refused" >&2; exit 255');
			const result = await runGoalVerify(request('npm test', { sshConfig }));
			expect(result).toMatchObject({
				status: 'spawn-error',
				error: expect.stringContaining('Build box'),
			});
		});

		it('signals the remote process on cancel, not only the local client', async () => {
			viaStandIn('echo up > up.pid; sleep 60');
			const check = request('npm test', { sshConfig });
			const running = runGoalVerify(check);
			await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'up.pid'))).toBe(true), {
				timeout: 5000,
			});
			cancelGoalVerify(check.id);
			expect(await running).toBeNull();
			expect(mockSignalRemote).toHaveBeenCalledWith(
				expect.objectContaining({ pidFile: expect.stringContaining('.pid'), sessionId: check.id }),
				'terminate'
			);
		});
	});
});
