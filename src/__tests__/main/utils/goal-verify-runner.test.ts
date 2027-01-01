/**
 * Tests for the verify-command runner. The local cases run real processes: the
 * contract is about exit codes, process trees and output, which a mocked spawn
 * cannot show. Most need a POSIX shell; Windows has its own set at the end. The
 * SSH cases drive a stand-in for the ssh client.
 *
 * @file src/main/utils/goal-verify-runner.ts
 */

import { spawnSync } from 'child_process';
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

import { isWindows } from '../../../shared/platformDetection';
import {
	WINDOWS_NOT_RUN_EXIT,
	printedMarker,
	windowsJobSpawn,
} from '../../../main/utils/supervised-command';
import { buildShellCommand } from '../../../main/utils/shell-escape';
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

describe.skipIf(isWindows())('runGoalVerify', () => {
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

	describe('for a hosted agent', () => {
		type RunOnHost = NonNullable<Parameters<typeof runGoalVerify>[0]['runOnHost']>;
		const ended = (shell: object): RunOnHost =>
			vi.fn(async () => ({ status: 'completed', answer: '', shell }) as never);

		it('runs on the host alone, and reads its exit code and output', async () => {
			const runOnHost = ended({ exitCode: 3, stdout: 'one\n', stderr: 'two' });
			const result = await runGoalVerify(request('touch ran-here; exit 3', { runOnHost }));
			expect(result).toMatchObject({ status: 'failed', exitCode: 3, output: 'one\ntwo' });
			expect(runOnHost).toHaveBeenCalledWith(
				expect.objectContaining({ prompt: 'touch ran-here; exit 3', shell: { goalVerify: true } })
			);
			expect(fs.existsSync(path.join(dir, 'ran-here'))).toBe(false);
		});

		it('passes only on exit code 0', async () => {
			const check = (shell: object) => runGoalVerify(request('true', { runOnHost: ended(shell) }));
			const quiet = { stdout: '', stderr: '' };
			expect(await check({ exitCode: 0, ...quiet })).toMatchObject({ status: 'passed' });
			expect(await check({ exitCode: null, ...quiet })).toMatchObject({ status: 'failed' });
			expect(await check({ exitCode: null, ...quiet, timedOut: true })).toMatchObject({
				status: 'timeout',
			});
		});

		it('is a failed check when the host cannot run it, and nothing when it was stopped', async () => {
			const lost: RunOnHost = async () => ({
				status: 'failed',
				error: 'Host down',
				started: false,
			});
			expect(await runGoalVerify(request('true', { runOnHost: lost }))).toMatchObject({
				status: 'spawn-error',
				error: 'Host down',
			});
			const stopped: RunOnHost = ({ signal }) =>
				new Promise((resolve) =>
					signal?.addEventListener('abort', () => resolve({ status: 'stopped', started: true }))
				);
			const check = request('true', { runOnHost: stopped });
			const running = runGoalVerify(check);
			cancelGoalVerify(check.id);
			expect(await running).toBeNull();
		});
	});

	it('is a failure when the agent has no directory, never a run in this one', async () => {
		const result = await runGoalVerify(request('true', { cwd: '' }));
		expect(result).toMatchObject({ status: 'spawn-error', exitCode: null });
	});

	it('kills the whole process tree on timeout', async () => {
		const running = runGoalVerify(
			request('sleep 60 & echo $! > child.pid; wait', { timeoutMs: 400 })
		);
		const child = await readPid('child.pid');
		expect(await running).toMatchObject({ status: 'timeout', exitCode: null });
		await vi.waitFor(() => expect(alive(child)).toBe(false));
	});

	it('does not time out a command that passed while a process it left holds its output', async () => {
		const result = await runGoalVerify(
			request('sleep 60 & echo $! > child.pid; exit 0', { timeoutMs: 1000 })
		);
		expect(result).toMatchObject({ status: 'passed', exitCode: 0 });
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

	it('ends a process it left behind even when that process holds no output open', async () => {
		await runGoalVerify(request('sleep 60 >/dev/null 2>&1 & echo $! > child.pid; exit 1'));
		const child = await readPid('child.pid');
		await vi.waitFor(() => expect(alive(child)).toBe(false));
	});

	it('compares all of a very long output, whatever its end looks like', async () => {
		// Over 2 MB, so the assertion at the top is dropped from what is kept.
		const check = (got: number, noise: number, repeats = 80000) =>
			runGoalVerify(
				request(
					`echo 'expected 100, got ${got}'; echo 'took ${noise}ms'; yes 'cleaning up the same thing again' | head -${repeats}; exit 1`
				)
			);
		const [first, same, shorter, changed] = await Promise.all([
			check(500, 7),
			check(500, 12345),
			// How often a line repeats does not matter, on either side of the cut.
			check(500, 7, 3),
			check(200, 7),
		]);
		expect(same?.fingerprint).toBe(first?.fingerprint);
		expect(shorter?.fingerprint).toBe(first?.fingerprint);
		expect(changed?.fingerprint).not.toBe(first?.fingerprint);
	});

	it('matches nothing when there is more output than it can compare', async () => {
		const flood = (command: string) => runGoalVerify(request(`${command}; exit 1`));
		const [first, second] = [await flood('seq 1 500010'), await flood('seq 1 500010')];
		expect(second?.fingerprint).not.toBe(first?.fingerprint);
		// Exactly at the limit, a repeated line is nothing new.
		const [full, repeated] = [await flood('seq 1 500000'), await flood('seq 1 500000; echo 1')];
		expect(repeated?.fingerprint).toBe(full?.fingerprint);
	}, 30_000);

	it('compares one very long line the same however it arrives', async () => {
		fs.writeFileSync(
			path.join(dir, 'long.js'),
			`const line = Array.from({ length: 400000 }, (_, i) => i).join(',');
const size = Number(process.argv[2]);
for (let i = 0; i < line.length; i += size) require('fs').writeSync(1, line.slice(i, i + size));
process.exitCode = 1;`
		);
		const [small, large] = await Promise.all(
			[3001, 50021].map((size) => runGoalVerify(request(`node long.js ${size}`)))
		);
		expect(small).toMatchObject({ status: 'failed', exitCode: 1 });
		expect(large?.fingerprint).toBe(small?.fingerprint);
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
				args: ['-c', expect.any(String), 'maestro-verify', 'npm test', expect.any(String)],
				cwd: '/srv/app',
				customEnvVars: { CI: '1' },
				launchViaStdinScript: true,
			});
			expect(result).toMatchObject({ status: 'failed', exitCode: 4, output: 'from remote' });
		});

		/** The script a real SSH run sends, run by a local bash that leads its own group. */
		const viaRealScript = () =>
			mockWrap.mockImplementation(async (config: { args: string[] }) => ({
				command: '/bin/bash',
				args: ['-s'],
				cwd: dir,
				sshStdinScript: `exec ${buildShellCommand('bash', config.args)}\n`,
				sshRemoteUsed: remote,
			}));

		it('ends processes the command left behind on the remote', async () => {
			viaRealScript();
			const result = await runGoalVerify(
				request(
					'sleep 60 & echo $! > a.pid; sleep 60 >/dev/null 2>&1 & echo $! > b.pid; echo "it\'s done"; exit 3',
					{ sshConfig }
				)
			);
			expect(result).toMatchObject({ status: 'failed', exitCode: 3, output: "it's done" });
			for (const name of ['a.pid', 'b.pid']) {
				const pid = await readPid(name);
				await vi.waitFor(() => expect(alive(pid)).toBe(false));
			}
		});

		it('keeps the recorded process alive while the command runs, so Stop can reach it', async () => {
			viaRealScript();
			const check = request('echo $PPID > parent.pid; sleep 60', { sshConfig });
			const running = runGoalVerify(check);
			const parent = await readPid('parent.pid');
			const recorded = fs
				.readdirSync('/tmp')
				.filter((name) => /^maestro-agent-.*\.pid$/.test(name))
				.map((name) => Number(fs.readFileSync(path.join('/tmp', name), 'utf8').split(' ')[0]));
			expect(recorded).toContain(parent);
			cancelGoalVerify(check.id);
			expect(await running).toBeNull();
		});

		it('accepts a passing command that prints the arguments of its own wrapper', async () => {
			viaRealScript();
			for (const code of [0, 254]) {
				const result = await runGoalVerify(
					request(`ps -o args= -p $PPID; exit ${code}`, { sshConfig })
				);
				expect(result?.output).toContain('maestro-verify');
				expect(result?.exitCode).toBe(code);
			}
		});

		it("does not take a command's own exit 255 for an unreachable host", async () => {
			viaRealScript();
			const result = await runGoalVerify(request('echo broken; exit 255', { sshConfig }));
			expect(result).toMatchObject({ status: 'failed', exitCode: 255, output: 'broken' });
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

describe.runIf(isWindows())('runGoalVerify on Windows', () => {
	let dir: string;
	const check = (id: string, command: string): GoalVerifyRequest => ({
		id,
		command,
		toolType: 'claude-code',
		cwd: dir,
		sshStore: { getSshRemotes: () => [] },
	});

	beforeEach(() => {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-verify-')));
		// Starts a background process that shares its output, records it, and ends.
		fs.writeFileSync(
			path.join(dir, 'leave.js'),
			`const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });
require('fs').writeFileSync('child.pid', String(c.pid));
console.log('left one');
if (process.argv[2] !== 'wait') process.exit(4);`
		);
	});
	afterEach(async () => {
		cancelAllGoalVerify();
		await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	});
	const childPid = () => Number(fs.readFileSync(path.join(dir, 'child.pid'), 'utf8'));

	it('reports the exit code and output, and keeps the quoting', async () => {
		const passed = await runGoalVerify(check('w1', `node -e "console.log('a  b')" && echo ok`));
		expect(passed).toMatchObject({ status: 'passed', exitCode: 0 });
		expect(passed?.output).toMatch(/a {2}b\s+ok/);
		const failed = await runGoalVerify(check('w2', 'node -e "process.exit(7)"'));
		expect(failed).toMatchObject({ status: 'failed', exitCode: 7, output: '' });
		// PowerShell ends a string at a typographic quote too.
		const quoted = await runGoalVerify(check('w5', `node -e "process.exit('it\u2019s'.length)"`));
		expect(quoted).toMatchObject({ status: 'failed', exitCode: 4 });
	}, 60_000);

	it('ends a process that a finished command left behind', async () => {
		const result = await runGoalVerify(check('w3', 'node leave.js'));
		expect(result).toMatchObject({ status: 'failed', exitCode: 4, output: 'left one' });
		await vi.waitFor(() => expect(alive(childPid())).toBe(false), { timeout: 10_000 });
	}, 60_000);

	it('says so when PowerShell is locked down and the command was not run', () => {
		const spawnable = windowsJobSpawn(
			{ command: '', args: [], cwd: dir, env: process.env, shell: true, sshRemote: null },
			'echo ran',
			'NOT-RUN'
		);
		const script = spawnable.args[spawnable.args.length - 1];
		const result = spawnSync(
			spawnable.command,
			[
				...spawnable.args.slice(0, -1),
				`$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n${script}`,
			],
			{ encoding: 'utf8', windowsHide: true }
		);
		expect(result.status).toBe(WINDOWS_NOT_RUN_EXIT);
		expect(printedMarker(result.stdout, 'NOT-RUN')).toBe(true);
		expect(result.stdout).not.toMatch(/^ran/m);
	}, 60_000);

	it('ends the whole tree on cancel', async () => {
		const running = runGoalVerify(check('w4', 'node leave.js wait'));
		await vi.waitFor(() => expect(childPid()).toBeGreaterThan(0), { timeout: 30_000 });
		cancelGoalVerify('w4');
		expect(await running).toBeNull();
		await vi.waitFor(() => expect(alive(childPid())).toBe(false), { timeout: 10_000 });
	}, 60_000);
});
