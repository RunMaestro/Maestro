/**
 * Tests for cue-shell-executor.
 *
 * Verifies that subscriptions with `action: command` + `command.mode: 'shell'`
 * spawn through `shell: true` (PATH-aware), in the owning session's project
 * root, with template substitution, captured stdout/stderr/exitCode, and
 * timeout enforcement.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChildProcess } from 'child_process';
import type { CueEvent, CueSubscription } from '../../../main/cue/cue-types';
import type { SessionInfo } from '../../../shared/types';
import type { TemplateContext } from '../../../shared/templateVariables';
import { MockChildProcess } from '../../helpers/mockChildProcess';

const mockCaptureException = vi.fn();
const mockCaptureMessage = vi.fn();
vi.mock('../../../main/utils/sentry', () => ({
	captureException: (...args: unknown[]) => mockCaptureException(...args),
	captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
}));

const mockGetShellPath = vi.fn(async () => '/login/shell/bin:/usr/bin:/bin');
vi.mock('../../../shared/maestro-lib/launch/getShellPath', () => ({
	getShellPath: () => mockGetShellPath(),
	peekShellPath: () => null,
}));

// Mock the ssh-spawn-wrapper's spawn builder. Mocking avoids pulling in the
// transitive ssh-command-builder → execFile chain, which would try to wrap
// the mocked `child_process` and break at module load. The failure message is
// a stand-in; its real wording is covered by the ssh-spawn-wrapper suite.
const { mockWrapSpawnWithSsh } = vi.hoisted(() => ({
	mockWrapSpawnWithSsh: vi.fn(),
}));
vi.mock('../../../shared/maestro-lib/launch/ssh-spawn-wrapper', () => ({
	wrapSpawnWithSsh: mockWrapSpawnWithSsh,
	sshUnresolvedRemoteMessage: (cfg: { remoteId: string | null }) =>
		`remote "${cfg.remoteId}" could not be resolved`,
}));

// Platform is mockable per-test; default is the POSIX kill path
// (child.kill('SIGTERM')) so signal-based assertions hold regardless of host
// OS - mirroring what CI exercises on Unix. The Windows test flips it to true
// to exercise the taskkill branch.
const { mockIsWindows, mockExecFile } = vi.hoisted(() => ({
	mockIsWindows: vi.fn(() => false),
	mockExecFile: vi.fn((_cmd: unknown, _args: unknown, cb?: unknown) => {
		if (typeof cb === 'function') (cb as (e: Error | null) => void)(null);
	}),
}));
vi.mock('../../../shared/platformDetection', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../shared/platformDetection')>();
	return {
		...actual,
		isWindows: () => mockIsWindows(),
	};
});

let mockChild: MockChildProcess;
const mockSpawn = vi.fn((..._args: unknown[]) => {
	mockChild = new MockChildProcess();
	return mockChild as unknown as ChildProcess;
});

vi.mock('child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('child_process')>();
	return {
		...actual,
		spawn: (...args: unknown[]) => mockSpawn(...args),
		execFile: (...args: unknown[]) => mockExecFile(...(args as [unknown, unknown, unknown?])),
		default: {
			...actual,
			spawn: (...args: unknown[]) => mockSpawn(...args),
			execFile: (...args: unknown[]) => mockExecFile(...(args as [unknown, unknown, unknown?])),
		},
	};
});

import { executeCueShell } from '../../../main/cue/cue-shell-executor';
import { getProcessList, stopProcess } from '../../../main/cue/cue-process-lifecycle';
import { wrapSpawnWithSsh } from '../../../shared/maestro-lib/launch/ssh-spawn-wrapper';
import { installHostedLaunchGuard } from '../../../main/utils/hosted-launch-guard';

function createSession(): SessionInfo {
	return {
		id: 'session-1',
		name: 'Test Session',
		toolType: 'claude-code',
		cwd: '/projects/test',
		projectRoot: '/projects/test',
	};
}

function createEvent(): CueEvent {
	return {
		id: 'evt-1',
		type: 'time.heartbeat',
		timestamp: '2026-04-16T10:00:00.000Z',
		triggerName: 'shell-test',
		payload: {},
	};
}

function createSubscription(overrides: Partial<CueSubscription> = {}): CueSubscription {
	return {
		name: 'shell-test',
		event: 'time.heartbeat',
		enabled: true,
		prompt: 'echo hello',
		action: 'command',
		command: { mode: 'shell', shell: 'echo hello' },
		...overrides,
	};
}

function createConfig(overrides: Record<string, unknown> = {}) {
	const templateContext: TemplateContext = {
		session: {
			id: 'session-1',
			name: 'Test Session',
			toolType: 'claude-code',
			cwd: '/projects/test',
			projectRoot: '/projects/test',
		},
	};
	return {
		runId: 'run-1',
		session: createSession(),
		subscription: createSubscription(),
		event: createEvent(),
		shellCommand: 'echo hello',
		projectRoot: '/projects/test',
		templateContext,
		timeoutMs: 30000,
		onLog: vi.fn(),
		...overrides,
	};
}

describe('cue-shell-executor', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		// Default to the POSIX branch; the Windows test opts in via mockReturnValue(true).
		mockIsWindows.mockReturnValue(false);
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('spawns nothing when stopped while the PATH probe is awaited', async () => {
		let finishProbe!: (value: string) => void;
		mockGetShellPath.mockImplementationOnce(
			() =>
				new Promise<string>((resolve) => {
					finishProbe = resolve;
				})
		);
		const controller = new AbortController();
		const promise = executeCueShell(createConfig({ signal: controller.signal }) as any);
		await vi.advanceTimersByTimeAsync(0);
		expect(mockGetShellPath).toHaveBeenCalledTimes(1);

		controller.abort();
		finishProbe('/usr/bin:/bin');
		const result = await promise;
		expect(mockSpawn).not.toHaveBeenCalled();
		expect(result).toMatchObject({ status: 'stopped', exitCode: null, stderr: '' });
	});

	it('spawns nothing when stopped while the SSH wrap is awaited', async () => {
		let finishWrap!: (value: unknown) => void;
		mockWrapSpawnWithSsh.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishWrap = resolve;
				}) as ReturnType<typeof wrapSpawnWithSsh>
		);
		const controller = new AbortController();
		const promise = executeCueShell(
			createConfig({
				signal: controller.signal,
				sshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				sshStore: { getSshRemotes: () => [] },
			}) as any
		);
		await vi.advanceTimersByTimeAsync(0);
		controller.abort();
		finishWrap({
			command: 'ssh',
			args: ['host', 'bash -c echo'],
			cwd: '/projects/test',
			sshRemoteUsed: { id: 'remote-1', name: 'r', host: 'h' },
		});
		const result = await promise;
		expect(mockSpawn).not.toHaveBeenCalled();
		expect(result.status).toBe('stopped');
	});

	it('spawns the command through the shell so PATH is honored', async () => {
		const config = createConfig();
		const promise = executeCueShell(config as any);
		await vi.advanceTimersByTimeAsync(0);

		expect(mockSpawn).toHaveBeenCalledTimes(1);
		const call = mockSpawn.mock.calls[0];
		expect(call[0]).toBe('echo hello');
		expect(call[1]).toEqual([]);
		const opts = call[2] as Record<string, unknown>;
		expect(opts.shell).toBe(true);
		expect(opts.cwd).toBe('/projects/test');
		const env = opts.env as Record<string, string>;
		// Local mode replaces PATH with the login-shell PATH so user-installed
		// binaries (msgvault, pnpm, etc.) resolve under macOS GUI launches.
		expect(env.PATH).toBe('/login/shell/bin:/usr/bin:/bin');
		expect(opts.stdio).toEqual(['ignore', 'pipe', 'pipe']);

		mockChild.emit('close', 0);
		await promise;
	});

	it('claims the Cue origin in the command env, over an inherited value', async () => {
		// What the command launches can start an agent turn (`maestro-cli send`),
		// which reads this to record the turn as Cue's.
		vi.stubEnv('MAESTRO_QUERY_SOURCE', 'user');
		const promise = executeCueShell(createConfig() as any);
		await vi.advanceTimersByTimeAsync(0);

		const opts = mockSpawn.mock.calls[0][2] as Record<string, unknown>;
		expect((opts.env as Record<string, string>).MAESTRO_QUERY_SOURCE).toBe('cue');

		mockChild.emit('close', 0);
		await promise;
		vi.unstubAllEnvs();
	});

	it('falls back to the expanded PATH, not the launchd PATH, when getShellPath fails (#1573)', async () => {
		const launchdPath = '/usr/bin:/bin:/usr/sbin:/sbin';
		const originalPath = process.env.PATH;
		process.env.PATH = launchdPath;
		try {
			mockGetShellPath.mockRejectedValueOnce(new Error('shell probe timed out'));
			const config = createConfig();
			const promise = executeCueShell(config as any);
			await vi.advanceTimersByTimeAsync(0);

			const opts = mockSpawn.mock.calls[0][2] as Record<string, unknown>;
			const env = opts.env as Record<string, string>;
			expect(env.PATH).not.toBe(launchdPath);
			expect(env.PATH).toContain('/usr/bin');
			if (process.platform !== 'win32') {
				const parts = env.PATH.split(':');
				expect(parts).toContain('/opt/homebrew/bin');
				expect(parts).toContain('/usr/local/bin');
			}
			expect(mockCaptureMessage).toHaveBeenCalledWith(
				expect.stringContaining('cue:shell falling back to expanded PATH'),
				'warning'
			);

			mockChild.emit('close', 0);
			await promise;
		} finally {
			process.env.PATH = originalPath;
		}
	});

	it('falls back to the expanded PATH when getShellPath returns nothing', async () => {
		mockGetShellPath.mockResolvedValueOnce('');
		const config = createConfig();
		const promise = executeCueShell(config as any);
		await vi.advanceTimersByTimeAsync(0);

		const opts = mockSpawn.mock.calls[0][2] as Record<string, unknown>;
		const env = opts.env as Record<string, string>;
		expect(env.PATH).toBeTruthy();
		if (process.platform !== 'win32') {
			expect(env.PATH.split(':')).toContain('/opt/homebrew/bin');
		}

		mockChild.emit('close', 0);
		await promise;
	});

	it('captures stdout, stderr, and exit code on success', async () => {
		const config = createConfig();
		const promise = executeCueShell(config as any);
		await vi.advanceTimersByTimeAsync(0);

		mockChild.stdout.emit('data', 'line one\n');
		mockChild.stdout.emit('data', 'line two\n');
		mockChild.stderr.emit('data', 'a warning\n');
		mockChild.emit('close', 0);

		const result = await promise;
		expect(result.status).toBe('completed');
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe('line one\nline two\n');
		expect(result.stderr).toBe('a warning\n');
		expect(result.subscriptionName).toBe('shell-test');
	});

	it('substitutes Cue template variables as quoted expansions, with the values in the env', async () => {
		const config = createConfig({
			shellCommand: 'echo {{CUE_RUN_ID}} from {{CUE_TRIGGER_NAME}}',
		});
		const promise = executeCueShell(config as any);
		await vi.advanceTimersByTimeAsync(0);

		const [cmd, , opts] = mockSpawn.mock.calls[0] as [
			string,
			string[],
			{ env: Record<string, string> },
		];
		expect(cmd).toBe('echo "${MAESTRO_VAR_CUE_RUN_ID}" from "${MAESTRO_VAR_CUE_TRIGGER_NAME}"');
		expect(opts.env.MAESTRO_VAR_CUE_RUN_ID).toBe('run-1');
		expect(opts.env.MAESTRO_VAR_CUE_TRIGGER_NAME).toBe('shell-test');

		mockChild.emit('close', 0);
		await promise;
	});

	describe('text from a pull request', () => {
		const prEvent = (title: string): CueEvent => ({
			id: 'evt-pr',
			type: 'github.pull_request',
			timestamp: '2026-04-16T10:00:00.000Z',
			triggerName: 'shell-test',
			payload: { number: 42, title },
		});

		it.skipIf(process.platform === 'win32')(
			'reaches the local shell as one literal argument, never as syntax',
			async () => {
				const { spawnSync } =
					await vi.importActual<typeof import('child_process')>('child_process');
				const fs = await vi.importActual<typeof import('fs')>('fs');
				const os = await vi.importActual<typeof import('os')>('os');
				const path = await vi.importActual<typeof import('path')>('path');
				const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-shell-injection-'));
				const marker = path.join(scratch, 'pwned');
				try {
					for (const title of [
						`"; touch ${marker} #`,
						`$(touch ${marker})`,
						`\`touch ${marker}\``,
					]) {
						for (const shellCommand of [
							'printf "[%s]" {{CUE_GH_TITLE}}',
							'printf "[%s]" "{{CUE_GH_TITLE}}"',
							"printf '[%s]' '{{CUE_GH_TITLE}}'",
						]) {
							mockSpawn.mockClear();
							const promise = executeCueShell(
								createConfig({ event: prEvent(title), shellCommand }) as any
							);
							await vi.advanceTimersByTimeAsync(0);

							const [cmd, , opts] = mockSpawn.mock.calls[0] as [
								string,
								string[],
								{ env: Record<string, string>; shell: boolean },
							];
							expect(opts.shell).toBe(true);
							expect(cmd).not.toContain(marker);
							expect(opts.env.MAESTRO_VAR_CUE_GH_TITLE).toBe(title);

							// Run what the executor would have spawned, in a real shell.
							const ran = spawnSync('/bin/sh', ['-c', cmd], {
								encoding: 'utf8',
								env: { ...opts.env, PATH: '/usr/bin:/bin' },
							});
							expect(ran.status).toBe(0);
							// printf repeats its format per argument: one `[...]` is one word.
							expect(ran.stdout).toBe(`[${title}]`);
							expect(fs.existsSync(marker)).toBe(false);

							mockChild.emit('close', 0);
							await promise;
						}
					}
				} finally {
					fs.rmSync(scratch, { recursive: true, force: true });
				}
			}
		);

		it('reaches an SSH remote as an exported variable, not as command text', async () => {
			const title = '"; touch /tmp/pwned #';
			mockWrapSpawnWithSsh.mockResolvedValue({
				command: 'ssh',
				args: ['user@host', 'remote command'],
				cwd: '/Users/local',
				customEnvVars: undefined,
				sshRemoteUsed: { id: 'remote-1', name: 'Server', host: 'host' },
			});

			const promise = executeCueShell(
				createConfig({
					event: prEvent(title),
					shellCommand: 'gh pr comment {{CUE_GH_NUMBER}} --body "Thanks: {{CUE_GH_TITLE}}"',
					sshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
					sshStore: { getSshRemotes: () => [] },
				}) as any
			);
			await vi.advanceTimersByTimeAsync(0);

			expect(mockWrapSpawnWithSsh).toHaveBeenCalledWith(
				{
					command: 'bash',
					args: [
						'-c',
						'gh pr comment "${MAESTRO_VAR_CUE_GH_NUMBER}" --body "Thanks: ${MAESTRO_VAR_CUE_GH_TITLE}"',
					],
					cwd: '/projects/test',
					customEnvVars: { MAESTRO_VAR_CUE_GH_NUMBER: '42', MAESTRO_VAR_CUE_GH_TITLE: title },
				},
				expect.anything(),
				expect.anything()
			);

			mockChild.emit('close', 0);
			expect((await promise).status).toBe('completed');
		});

		it('still passes values as data on a Windows host when the command runs over SSH', async () => {
			mockIsWindows.mockReturnValue(true);
			mockWrapSpawnWithSsh.mockResolvedValue({
				command: 'ssh',
				args: ['user@host', 'remote command'],
				cwd: 'C:\\Users\\local',
				customEnvVars: undefined,
				sshRemoteUsed: { id: 'remote-1', name: 'Server', host: 'host' },
			});

			const promise = executeCueShell(
				createConfig({
					event: prEvent('$(id)'),
					shellCommand: 'echo {{CUE_GH_TITLE}}',
					sshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
					sshStore: { getSshRemotes: () => [] },
				}) as any
			);
			await vi.advanceTimersByTimeAsync(0);

			expect(mockWrapSpawnWithSsh).toHaveBeenCalledWith(
				expect.objectContaining({
					args: ['-c', 'echo "${MAESTRO_VAR_CUE_GH_TITLE}"'],
					customEnvVars: { MAESTRO_VAR_CUE_GH_TITLE: '$(id)' },
				}),
				expect.anything(),
				expect.anything()
			);

			mockChild.emit('close', 0);
			await promise;
		});

		it('is refused in a local Windows shell command, with nothing spawned', async () => {
			mockIsWindows.mockReturnValue(true);
			const onLog = vi.fn();

			const result = await executeCueShell(
				createConfig({
					event: prEvent('a & calc'),
					shellCommand: 'echo {{CUE_GH_NUMBER}} {{CUE_GH_TITLE}}',
					onLog,
				}) as any
			);

			expect(mockSpawn).not.toHaveBeenCalled();
			expect(result.status).toBe('failed');
			// Only the variable that carries outside text is named.
			expect(result.stderr).toContain('{{CUE_GH_TITLE}}');
			expect(result.stderr).not.toContain('{{CUE_GH_NUMBER}}');
			expect(onLog).toHaveBeenCalledWith('error', expect.stringContaining('{{CUE_GH_TITLE}}'));
		});

		it('keeps the plain substitution in a local Windows shell command without outside text', async () => {
			mockIsWindows.mockReturnValue(true);
			const promise = executeCueShell(
				createConfig({
					event: prEvent('ignored'),
					shellCommand: 'echo {{CUE_GH_NUMBER}} {{CUE_RUN_ID}}',
				}) as any
			);
			await vi.advanceTimersByTimeAsync(0);

			expect(mockSpawn.mock.calls[0][0]).toBe('echo 42 run-1');

			mockChild.emit('close', 0);
			await promise;
		});

		it('fails without spawning when a placeholder sits in a quoted heredoc', async () => {
			const onLog = vi.fn();
			const result = await executeCueShell(
				createConfig({
					event: prEvent('x'),
					shellCommand: "cat <<'EOF'\n{{CUE_GH_TITLE}}\nEOF",
					onLog,
				}) as any
			);

			expect(mockSpawn).not.toHaveBeenCalled();
			expect(result.status).toBe('failed');
			expect(result.stderr).toMatch(/\{\{CUE_GH_TITLE\}\} is inside a quoted heredoc/);
			expect(onLog).toHaveBeenCalledWith('error', expect.stringContaining('quoted heredoc'));
		});

		it('populates sanitized CUE_* env vars (stripping NULs and capping at 32KB) and strips inherited loader vars', async () => {
			vi.stubEnv('LD_PRELOAD', '/tmp/evil.so');
			vi.stubEnv('DYLD_INSERT_LIBRARIES', '/tmp/evil.dylib');
			vi.stubEnv('BASH_ENV', '/tmp/evil.sh');
			vi.stubEnv('NODE_OPTIONS', '--require /tmp/evil.js');
			vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
			vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
			vi.stubEnv('HOME', '/Users/tester');
			try {
				const longTitle = 'A'.repeat(40_000) + '\0trailing';
				const promise = executeCueShell(
					createConfig({
						event: prEvent(longTitle),
						shellCommand: 'printf "%s" "$CUE_GH_TITLE"',
					}) as any
				);
				await vi.advanceTimersByTimeAsync(0);

				const [, , opts] = mockSpawn.mock.calls[0] as [
					string,
					string[],
					{ env: Record<string, string> },
				];
				expect(opts.env.CUE_GH_TITLE).toHaveLength(32 * 1024);
				expect(opts.env.CUE_GH_TITLE).not.toContain('\0');
				expect(opts.env.CUE_EVENT_TYPE).toBe('github.pull_request');
				expect(opts.env.CUE_RUN_ID).toBe('run-1');
				expect(opts.env.HOME).toBe('/Users/tester');
				expect(opts.env.PATH).toBe('/login/shell/bin:/usr/bin:/bin');
				expect(opts.env.LD_PRELOAD).toBeUndefined();
				expect(opts.env.DYLD_INSERT_LIBRARIES).toBeUndefined();
				expect(opts.env.BASH_ENV).toBeUndefined();
				expect(opts.env.NODE_OPTIONS).toBeUndefined();
				expect(opts.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
				expect(opts.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();

				mockChild.emit('close', 0);
				await promise;
			} finally {
				vi.unstubAllEnvs();
			}
		});

		it('rejects %COMSPEC% and cmd.exe metacharacters interpolated on local Windows even via non-GitHub vars', async () => {
			mockIsWindows.mockReturnValue(true);
			const onLog = vi.fn();
			const result = await executeCueShell(
				createConfig({
					event: {
						id: 'evt-file',
						type: 'file.changed',
						timestamp: '2026-04-16T10:00:00.000Z',
						triggerName: 'shell-test',
						payload: { filename: '%COMSPEC% & calc.exe' },
					},
					shellCommand: 'echo {{CUE_FILE_NAME}}',
					onLog,
				}) as any
			);

			expect(mockSpawn).not.toHaveBeenCalled();
			expect(result.status).toBe('failed');
			expect(result.executionStarted).toBe(false);
			expect(result.stderr).toContain('cue.floor.shell-arg-safety');
			expect(result.stderr).toContain('{{CUE_FILE_NAME}}');
		});

		it('rejects shell_arg_mode "posix-quoted" on local Windows cmd.exe (Tier 0 hard floor)', async () => {
			mockIsWindows.mockReturnValue(true);
			const onLog = vi.fn();
			const result = await executeCueShell(
				createConfig({
					event: prEvent('%COMSPEC% & calc'),
					subscription: createSubscription({
						shell_arg_mode: 'posix-quoted',
						command: {
							mode: 'shell',
							shell: 'echo {{CUE_GH_TITLE}}',
							shell_arg_mode: 'posix-quoted',
						},
					}),
					shellCommand: 'echo {{CUE_GH_TITLE}}',
					onLog,
				}) as any
			);

			expect(mockSpawn).not.toHaveBeenCalled();
			expect(result.status).toBe('failed');
			expect(result.executionStarted).toBe(false);
			expect(result.stderr).toContain('cue.floor.shell-arg-safety');
			expect(result.stderr).toContain('posix-quoted');
			expect(result.stderr).toContain('Windows cmd.exe');
		});

		it('rejects shell_arg_mode "raw-legacy" fail-closed without a policy waiver', async () => {
			const onLog = vi.fn();
			const result = await executeCueShell(
				createConfig({
					event: prEvent('$(id)'),
					subscription: createSubscription({ shell_arg_mode: 'raw-legacy' }),
					shellCommand: 'echo {{CUE_GH_TITLE}}',
					onLog,
				}) as any
			);

			expect(mockSpawn).not.toHaveBeenCalled();
			expect(result.status).toBe('failed');
			expect(result.executionStarted).toBe(false);
			expect(result.stderr).toContain('raw-legacy');
			expect(result.stderr).toContain('cue.risk.shell-untrusted-payload');
		});

		it('re-checks an env-only shell command on an external trigger at run time', async () => {
			// A cue.yaml edited on disk never passes the save-time check, so the
			// executor must refuse an unwaived shell action on github.* itself.
			const result = await executeCueShell(
				createConfig({
					event: prEvent('hello'),
					subscription: createSubscription({ event: 'github.pull_request' }),
					shellCommand: 'echo "$CUE_GH_TITLE"',
				}) as any
			);

			expect(mockSpawn).not.toHaveBeenCalled();
			expect(result.status).toBe('failed');
			expect(result.executionStarted).toBe(false);
			expect(result.stderr).toContain('cue.risk.shell-untrusted-payload');
			expect(result.stderr).toContain('external trigger "github.pull_request"');
		});

		it('does not gate an env-only shell command on a local trigger', async () => {
			const promise = executeCueShell(
				createConfig({ subscription: createSubscription({ event: 'time.heartbeat' }) }) as any
			);
			await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
			mockChild.emit('spawn');
			mockChild.emit('close', 0);
			expect((await promise).status).toBe('completed');
		});

		describe('shell_arg_mode "raw-legacy" policy waiver enforcement', () => {
			async function setupPolicyFixture(yamlSubscriptions: string) {
				const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
				const os = await vi.importActual<typeof import('node:os')>('node:os');
				const path = await vi.importActual<typeof import('node:path')>('node:path');
				const { initCueDb, closeCueDb } = await import('../../../main/cue/cue-db');
				const { createCuePolicyServiceForDataDir } =
					await import('../../../main/cue/policy/cue-policy-runtime');

				const tmpDir = fs.realpathSync.native(
					fs.mkdtempSync(path.join(os.tmpdir(), 'cue-shell-raw-legacy-'))
				);
				const projectDir = path.join(tmpDir, 'proj');
				const dataDir = path.join(tmpDir, 'data');
				fs.mkdirSync(path.join(projectDir, '.maestro'), { recursive: true });
				fs.mkdirSync(dataDir, { recursive: true });
				initCueDb(undefined, path.join(dataDir, 'cue.db'));

				const yamlText = `settings:\n  max_concurrent: 2\nsubscriptions:\n${yamlSubscriptions}\n`;
				const yamlPath = path.join(projectDir, '.maestro', 'cue.yaml');
				fs.writeFileSync(yamlPath, yamlText, 'utf-8');

				const runtime = await createCuePolicyServiceForDataDir({
					dataDir,
					policyKeyFilePath: path.join(dataDir, 'policy.key'),
					useWorker: false,
				});

				return {
					fs,
					tmpDir,
					projectDir,
					yamlPath,
					yamlText,
					service: runtime.service,
					cleanup: async () => {
						await runtime.dispose();
						closeCueDb();
						fs.rmSync(tmpDir, { recursive: true, force: true });
					},
				};
			}

			it('refuses raw-legacy when policyService is present but has no matching waiver', async () => {
				vi.useRealTimers();
				const fixture = await setupPolicyFixture(
					[
						'  - name: shell-test',
						'    event: github.pull_request',
						'    action: command',
						'    shell_arg_mode: raw-legacy',
						'    command:',
						'      mode: shell',
						'      shell: "echo {{CUE_GH_TITLE}}"',
						'      shell_arg_mode: raw-legacy',
					].join('\n')
				);
				try {
					const result = await executeCueShell(
						createConfig({
							projectRoot: fixture.projectDir,
							event: prEvent('hello-raw'),
							subscription: createSubscription({
								event: 'github.pull_request',
								shell_arg_mode: 'raw-legacy',
								command: {
									mode: 'shell',
									shell: 'echo {{CUE_GH_TITLE}}',
									shell_arg_mode: 'raw-legacy',
								},
							}),
							shellCommand: 'echo {{CUE_GH_TITLE}}',
							policyService: fixture.service,
						}) as any
					);
					expect(mockSpawn).not.toHaveBeenCalled();
					expect(result.status).toBe('failed');
					expect(result.executionStarted).toBe(false);
					expect(result.stderr).toContain('cue.risk.shell-untrusted-payload');
					expect(result.stderr).toContain('raw-legacy');
				} finally {
					await fixture.cleanup();
				}
			});

			it('executes raw-substituted command when an active matching cue.risk.shell-untrusted-payload waiver exists', async () => {
				vi.useRealTimers();
				const fixture = await setupPolicyFixture(
					[
						'  - name: shell-test',
						'    event: github.pull_request',
						'    action: command',
						'    shell_arg_mode: raw-legacy',
						'    command:',
						'      mode: shell',
						'      shell: "echo {{CUE_GH_TITLE}}"',
						'      shell_arg_mode: raw-legacy',
					].join('\n')
				);
				try {
					const evalResult = await fixture.service.evaluateConfig({
						yamlText: fixture.yamlText,
						projectRoot: fixture.projectDir,
						chokePoint: 'config-save',
					});
					const violation = evalResult.violations.find(
						(v) => v.policyId === 'cue.risk.shell-untrusted-payload'
					);
					expect(violation).toBeDefined();

					await fixture.service.grantWaiver({
						policyId: 'cue.risk.shell-untrusted-payload',
						scope: 'subscription',
						actorSurface: 'desktop',
						projectRoot: fixture.projectDir,
						sessionId: 'session-1',
						subscriptionName: 'shell-test',
						subscriptionHash: violation!.subscriptionHash,
						configHash: violation!.configHash,
					});

					const promise = executeCueShell(
						createConfig({
							projectRoot: fixture.projectDir,
							event: prEvent('hello world'),
							subscription: createSubscription({
								event: 'github.pull_request',
								shell_arg_mode: 'raw-legacy',
								command: {
									mode: 'shell',
									shell: 'echo {{CUE_GH_TITLE}}',
									shell_arg_mode: 'raw-legacy',
								},
							}),
							shellCommand: 'echo {{CUE_GH_TITLE}}',
							policyService: fixture.service,
						}) as any
					);

					await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
					const [cmd, , opts] = mockSpawn.mock.calls[0] as [
						string,
						string[],
						{ env: Record<string, string>; shell: boolean },
					];
					expect(cmd).toBe('echo hello world');
					expect(opts.shell).toBe(true);
					expect(opts.env.MAESTRO_VAR_CUE_GH_TITLE).toBeUndefined();

					mockChild.emit('spawn');
					mockChild.emit('close', 0);
					const result = await promise;
					expect(result.status).toBe('completed');
				} finally {
					await fixture.cleanup();
				}
			});

			it('runs an env-only shell command on an external trigger only with a matching waiver', async () => {
				vi.useRealTimers();
				const fixture = await setupPolicyFixture(
					[
						'  - name: shell-test',
						'    event: github.pull_request',
						'    action: command',
						'    command:',
						'      mode: shell',
						'      shell: "echo \\"$CUE_GH_TITLE\\""',
					].join('\n')
				);
				const config = () =>
					createConfig({
						projectRoot: fixture.projectDir,
						event: prEvent('hello'),
						subscription: createSubscription({
							event: 'github.pull_request',
							command: { mode: 'shell', shell: 'echo "$CUE_GH_TITLE"' },
						}),
						shellCommand: 'echo "$CUE_GH_TITLE"',
						policyService: fixture.service,
					}) as any;
				try {
					const refused = await executeCueShell(config());
					expect(mockSpawn).not.toHaveBeenCalled();
					expect(refused.status).toBe('failed');
					expect(refused.stderr).toContain('cue.risk.shell-untrusted-payload');

					// The save-time check flags the same subscription; waiving it there
					// is what lets the run through.
					const evalResult = await fixture.service.evaluateConfig({
						yamlText: fixture.yamlText,
						projectRoot: fixture.projectDir,
						chokePoint: 'config-save',
					});
					const violation = evalResult.violations.find(
						(v) => v.policyId === 'cue.risk.shell-untrusted-payload'
					);
					expect(violation).toBeDefined();
					await fixture.service.grantWaiver({
						policyId: 'cue.risk.shell-untrusted-payload',
						scope: 'subscription',
						actorSurface: 'desktop-ui',
						projectRoot: fixture.projectDir,
						sessionId: 'session-1',
						subscriptionName: 'shell-test',
						subscriptionHash: violation!.subscriptionHash,
						configHash: violation!.configHash,
					});

					const promise = executeCueShell(config());
					await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
					mockChild.emit('spawn');
					mockChild.emit('close', 0);
					expect((await promise).status).toBe('completed');
				} finally {
					await fixture.cleanup();
				}
			});

			it('consumes a once waiver on first execution and refuses the second execution', async () => {
				vi.useRealTimers();
				const fixture = await setupPolicyFixture(
					[
						'  - name: shell-test',
						'    event: github.pull_request',
						'    action: command',
						'    shell_arg_mode: raw-legacy',
						'    command:',
						'      mode: shell',
						'      shell: "echo {{CUE_GH_TITLE}}"',
						'      shell_arg_mode: raw-legacy',
					].join('\n')
				);
				try {
					const evalResult = await fixture.service.evaluateConfig({
						yamlText: fixture.yamlText,
						projectRoot: fixture.projectDir,
						chokePoint: 'config-save',
					});
					const violation = evalResult.violations.find(
						(v) => v.policyId === 'cue.risk.shell-untrusted-payload'
					);
					await fixture.service.grantWaiver({
						policyId: 'cue.risk.shell-untrusted-payload',
						scope: 'once',
						actorSurface: 'desktop',
						projectRoot: fixture.projectDir,
						sessionId: 'session-1',
						subscriptionName: 'shell-test',
						subscriptionHash: violation!.subscriptionHash,
						configHash: violation!.configHash,
					});

					const sub = createSubscription({
						event: 'github.pull_request',
						shell_arg_mode: 'raw-legacy',
						command: {
							mode: 'shell',
							shell: 'echo {{CUE_GH_TITLE}}',
							shell_arg_mode: 'raw-legacy',
						},
					});

					// First execution succeeds and consumes the once waiver
					const firstPromise = executeCueShell(
						createConfig({
							runId: 'run-once-1',
							projectRoot: fixture.projectDir,
							event: prEvent('first-run'),
							subscription: sub,
							shellCommand: 'echo {{CUE_GH_TITLE}}',
							policyService: fixture.service,
						}) as any
					);
					await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
					mockChild.emit('spawn');
					mockChild.emit('close', 0);
					const first = await firstPromise;
					expect(first.status).toBe('completed');

					// Second execution fails closed because the once waiver was consumed
					mockSpawn.mockClear();
					const second = await executeCueShell(
						createConfig({
							runId: 'run-once-2',
							projectRoot: fixture.projectDir,
							event: prEvent('second-run'),
							subscription: sub,
							shellCommand: 'echo {{CUE_GH_TITLE}}',
							policyService: fixture.service,
						}) as any
					);
					expect(mockSpawn).not.toHaveBeenCalled();
					expect(second.status).toBe('failed');
					expect(second.stderr).toContain('cue.risk.shell-untrusted-payload');
				} finally {
					await fixture.cleanup();
				}
			});

			it('rejects waivers bound to a different session, different subscription, or drifted YAML hash', async () => {
				vi.useRealTimers();
				const fixture = await setupPolicyFixture(
					[
						'  - name: shell-test',
						'    event: github.pull_request',
						'    action: command',
						'    shell_arg_mode: raw-legacy',
						'    command:',
						'      mode: shell',
						'      shell: "echo {{CUE_GH_TITLE}}"',
						'      shell_arg_mode: raw-legacy',
					].join('\n')
				);
				try {
					const evalResult = await fixture.service.evaluateConfig({
						yamlText: fixture.yamlText,
						projectRoot: fixture.projectDir,
						chokePoint: 'config-save',
					});
					const violation = evalResult.violations.find(
						(v) => v.policyId === 'cue.risk.shell-untrusted-payload'
					);

					// 1. Waiver bound to a different session and different subscription
					await fixture.service.grantWaiver({
						policyId: 'cue.risk.shell-untrusted-payload',
						scope: 'subscription',
						actorSurface: 'desktop',
						projectRoot: fixture.projectDir,
						sessionId: 'other-session',
						subscriptionName: 'shell-test',
						subscriptionHash: violation!.subscriptionHash,
						configHash: violation!.configHash,
					});
					await fixture.service.grantWaiver({
						policyId: 'cue.risk.shell-untrusted-payload',
						scope: 'subscription',
						actorSurface: 'desktop',
						projectRoot: fixture.projectDir,
						sessionId: 'session-1',
						subscriptionName: 'other-sub',
						subscriptionHash: violation!.subscriptionHash,
						configHash: violation!.configHash,
					});

					const sub = createSubscription({
						event: 'github.pull_request',
						shell_arg_mode: 'raw-legacy',
						command: {
							mode: 'shell',
							shell: 'echo {{CUE_GH_TITLE}}',
							shell_arg_mode: 'raw-legacy',
						},
					});

					const wrongTarget = await executeCueShell(
						createConfig({
							projectRoot: fixture.projectDir,
							event: prEvent('blocked'),
							subscription: sub,
							shellCommand: 'echo {{CUE_GH_TITLE}}',
							policyService: fixture.service,
						}) as any
					);
					expect(mockSpawn).not.toHaveBeenCalled();
					expect(wrongTarget.status).toBe('failed');

					// 2. Grant matching waiver, then drift cue.yaml on disk
					await fixture.service.grantWaiver({
						policyId: 'cue.risk.shell-untrusted-payload',
						scope: 'subscription',
						actorSurface: 'desktop',
						projectRoot: fixture.projectDir,
						sessionId: 'session-1',
						subscriptionName: 'shell-test',
						subscriptionHash: violation!.subscriptionHash,
						configHash: violation!.configHash,
					});
					fixture.fs.writeFileSync(
						fixture.yamlPath,
						[
							'settings:',
							'  max_concurrent: 2',
							'subscriptions:',
							'  - name: shell-test',
							'    event: github.pull_request',
							'    action: command',
							'    shell_arg_mode: raw-legacy',
							'    command:',
							'      mode: shell',
							'      shell: "printf %s {{CUE_GH_TITLE}}"',
							'      shell_arg_mode: raw-legacy',
						].join('\n'),
						'utf-8'
					);

					const drifted = await executeCueShell(
						createConfig({
							projectRoot: fixture.projectDir,
							event: prEvent('drifted'),
							subscription: sub,
							shellCommand: 'printf %s {{CUE_GH_TITLE}}',
							policyService: fixture.service,
						}) as any
					);
					expect(mockSpawn).not.toHaveBeenCalled();
					expect(drifted.status).toBe('failed');
				} finally {
					await fixture.cleanup();
				}
			});

			it('refuses a stale queued raw-legacy command A even after cue.yaml is edited to benign command B and B is approved', async () => {
				vi.useRealTimers();
				// Start with Command A on disk (unapproved) and queued in memory, then
				// edit cue.yaml to benign Command B and grant a once waiver for Command B.
				const fixture = await setupPolicyFixture(
					[
						'  - name: shell-test',
						'    event: github.pull_request',
						'    action: command',
						'    shell_arg_mode: raw-legacy',
						'    command:',
						'      mode: shell',
						'      shell: "echo benign {{CUE_GH_TITLE}}"',
						'      shell_arg_mode: raw-legacy',
					].join('\n')
				);
				try {
					const evalB = await fixture.service.evaluateConfig({
						yamlText: fixture.yamlText,
						projectRoot: fixture.projectDir,
						sessionId: 'session-1',
						chokePoint: 'config-save',
					});
					const violationB = evalB.violations.find(
						(v) => v.policyId === 'cue.risk.shell-untrusted-payload'
					);
					expect(violationB).toBeDefined();

					// Approve ONLY Command B (once waiver)
					await fixture.service.grantWaiver({
						policyId: 'cue.risk.shell-untrusted-payload',
						scope: 'once',
						actorSurface: 'desktop',
						projectRoot: fixture.projectDir,
						sessionId: 'session-1',
						subscriptionName: 'shell-test',
						subscriptionHash: violationB!.subscriptionHash,
						configHash: violationB!.configHash,
					});

					// Attempt to execute stale queued Command A under subscription "shell-test"
					const queuedCommandA = await executeCueShell(
						createConfig({
							projectRoot: fixture.projectDir,
							event: prEvent('attack'),
							subscription: createSubscription({
								event: 'github.pull_request',
								shell_arg_mode: 'raw-legacy',
								command: {
									mode: 'shell',
									shell: 'rm -rf /tmp/evil && echo {{CUE_GH_TITLE}}',
									shell_arg_mode: 'raw-legacy',
								},
							}),
							shellCommand: 'rm -rf /tmp/evil && echo {{CUE_GH_TITLE}}',
							policyService: fixture.service,
						}) as any
					);
					expect(mockSpawn).not.toHaveBeenCalled();
					expect(queuedCommandA.status).toBe('failed');
					expect(queuedCommandA.executionStarted).toBe(false);
					expect(queuedCommandA.stderr).toContain('no longer matches the saved subscription');

					// Also verify Command B's once waiver was NOT consumed by the rejected stale run,
					// so Command B itself still runs cleanly.
					const promiseB = executeCueShell(
						createConfig({
							projectRoot: fixture.projectDir,
							event: prEvent('safe'),
							subscription: createSubscription({
								event: 'github.pull_request',
								shell_arg_mode: 'raw-legacy',
								command: {
									mode: 'shell',
									shell: 'echo benign {{CUE_GH_TITLE}}',
									shell_arg_mode: 'raw-legacy',
								},
							}),
							shellCommand: 'echo benign {{CUE_GH_TITLE}}',
							policyService: fixture.service,
						}) as any
					);
					await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
					mockChild.stdout.emit('data', Buffer.from('benign safe\n'));
					mockChild.emit('close', 0, null);
					const resultB = await promiseB;
					expect(resultB.status).toBe('completed');
				} finally {
					await fixture.cleanup();
				}
			});

			it('refuses a stale queued raw-legacy command when cue.yaml was tightened to env-only', async () => {
				vi.useRealTimers();
				const fixture = await setupPolicyFixture(
					[
						'  - name: shell-test',
						'    event: github.pull_request',
						'    action: command',
						'    shell_arg_mode: env-only',
						'    command:',
						'      mode: shell',
						'      shell: "echo {{CUE_GH_TITLE}}"',
						'      shell_arg_mode: env-only',
					].join('\n')
				);
				try {
					const staleRaw = await executeCueShell(
						createConfig({
							projectRoot: fixture.projectDir,
							event: prEvent('payload'),
							subscription: createSubscription({
								event: 'github.pull_request',
								shell_arg_mode: 'raw-legacy',
								command: {
									mode: 'shell',
									shell: 'echo {{CUE_GH_TITLE}}',
									shell_arg_mode: 'raw-legacy',
								},
							}),
							shellCommand: 'echo {{CUE_GH_TITLE}}',
							policyService: fixture.service,
						}) as any
					);
					expect(mockSpawn).not.toHaveBeenCalled();
					expect(staleRaw.status).toBe('failed');
					expect(staleRaw.stderr).toContain('no longer matches the saved subscription');
				} finally {
					await fixture.cleanup();
				}
			});
		});

		it.skipIf(process.platform === 'win32')(
			'strictly POSIX single-quotes payloads in explicit posix-quoted mode without executing syntax',
			async () => {
				const { spawnSync } =
					await vi.importActual<typeof import('child_process')>('child_process');
				const fs = await vi.importActual<typeof import('fs')>('fs');
				const os = await vi.importActual<typeof import('os')>('os');
				const path = await vi.importActual<typeof import('path')>('path');
				const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-shell-posix-quoted-'));
				const marker = path.join(scratch, 'pwned');
				try {
					for (const title of [
						`$(touch ${marker})`,
						`\`touch ${marker}\``,
						`; rm -rf / # 'quoted'`,
						`it's $(id) & %COMSPEC%`,
					]) {
						for (const shellCommand of [
							'printf "[%s]" {{CUE_GH_TITLE}}',
							'printf "[%s]" "{{CUE_GH_TITLE}}"',
							"printf '[%s]' '{{CUE_GH_TITLE}}'",
						]) {
							mockSpawn.mockClear();
							const promise = executeCueShell(
								createConfig({
									event: prEvent(title),
									subscription: createSubscription({ shell_arg_mode: 'posix-quoted' }),
									shellCommand,
								}) as any
							);
							await vi.advanceTimersByTimeAsync(0);

							const [cmd, , opts] = mockSpawn.mock.calls[0] as [
								string,
								string[],
								{ env: Record<string, string>; shell: boolean },
							];
							expect(opts.shell).toBe(true);
							expect(opts.env.MAESTRO_VAR_CUE_GH_TITLE).toBeUndefined();
							expect(opts.env.CUE_GH_TITLE).toBe(title);

							const ran = spawnSync('/bin/sh', ['-c', cmd], {
								encoding: 'utf8',
								env: { ...opts.env, PATH: '/usr/bin:/bin' },
							});
							expect(ran.status).toBe(0);
							expect(ran.stdout).toBe(`[${title}]`);
							expect(fs.existsSync(marker)).toBe(false);

							mockChild.emit('close', 0);
							await promise;
						}
					}
				} finally {
					fs.rmSync(scratch, { recursive: true, force: true });
				}
			}
		);

		it('exports referenced $CUE_* env vars on SSH remote commands in env-only mode', async () => {
			mockWrapSpawnWithSsh.mockResolvedValue({
				command: 'ssh',
				args: ['user@host', 'remote command'],
				cwd: '/Users/local',
				customEnvVars: undefined,
				sshRemoteUsed: { id: 'remote-1', name: 'Server', host: 'host' },
			});

			const promise = executeCueShell(
				createConfig({
					event: prEvent('$(id); rm -rf /'),
					shellCommand: 'printf "%s" "$CUE_GH_TITLE"',
					sshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
					sshStore: { getSshRemotes: () => [] },
				}) as any
			);
			await vi.advanceTimersByTimeAsync(0);

			expect(mockWrapSpawnWithSsh).toHaveBeenCalledWith(
				expect.objectContaining({
					args: ['-c', 'printf "%s" "$CUE_GH_TITLE"'],
					customEnvVars: { CUE_GH_TITLE: '$(id); rm -rf /' },
				}),
				expect.anything(),
				expect.anything()
			);

			mockChild.emit('close', 0);
			await promise;
		});
	});

	it('returns a failed result without spawning when the command is empty', async () => {
		const config = createConfig({ shellCommand: '   ' });
		const result = await executeCueShell(config as any);
		expect(mockSpawn).not.toHaveBeenCalled();
		expect(result.status).toBe('failed');
		expect(result.stderr).toMatch(/no shell command/i);
	});

	it('kills the process and reports timeout when it exceeds timeoutMs', async () => {
		const config = createConfig({ timeoutMs: 1000 });
		const promise = executeCueShell(config as any);
		await vi.advanceTimersByTimeAsync(0);

		await vi.advanceTimersByTimeAsync(1000);
		expect(mockChild.killed).toBe(true);

		mockChild.emit('close', null);
		const result = await promise;
		expect(result.status).toBe('timeout');
	});

	it('lists a running shell command in the shared Cue registry until it settles', async () => {
		const config = createConfig();
		const promise = executeCueShell(config as any);
		await vi.advanceTimersByTimeAsync(0);

		// The Process Monitor reads this list - a shell run missing from it is
		// invisible there and cannot be stopped from the UI.
		expect(getProcessList()).toContainEqual(
			expect.objectContaining({ runId: 'run-1', pid: 54321, toolType: 'terminal' })
		);

		mockChild.emit('close', 0);
		await promise;
		expect(getProcessList()).not.toContainEqual(expect.objectContaining({ runId: 'run-1' }));
	});

	it('stopProcess signals an active shell run and returns true', async () => {
		const config = createConfig();
		const promise = executeCueShell(config as any);
		await vi.advanceTimersByTimeAsync(0);

		const stopped = stopProcess('run-1');
		expect(stopped).toBe(true);
		expect(mockChild.killed).toBe(true);

		mockChild.emit('close', null);
		await promise;
	});

	it('stopProcess uses taskkill /t /f on Windows instead of POSIX signals', async () => {
		mockIsWindows.mockReturnValue(true);
		const config = createConfig();
		const promise = executeCueShell(config as any);
		await vi.advanceTimersByTimeAsync(0);

		const stopped = stopProcess('run-1');
		expect(stopped).toBe(true);
		expect(mockExecFile).toHaveBeenCalledWith(
			'taskkill',
			['/pid', String(mockChild.pid), '/t', '/f'],
			// taskkill is bounded so a hung tree walk cannot hold the stop ladder.
			{ timeout: expect.any(Number) },
			expect.any(Function)
		);
		// POSIX signals are a no-op for shell-spawned trees on Windows.
		expect(mockChild.killed).toBe(false);

		mockChild.emit('close', null);
		await promise;
	});

	it('stopProcess returns false for unknown runId', () => {
		expect(stopProcess('does-not-exist')).toBe(false);
	});

	it('reports failed status when spawn throws synchronously', async () => {
		mockSpawn.mockImplementationOnce(() => {
			throw new Error('command not found');
		});
		const config = createConfig();
		const result = await executeCueShell(config as any);
		expect(result.status).toBe('failed');
		expect(result.stderr).toContain('command not found');
		expect(mockCaptureException).toHaveBeenCalled();
	});

	describe("a hosted agent's command", () => {
		const runTurn = vi.fn();
		const sshRemoteConfig = { enabled: true, remoteId: 'remote-1' };
		const sshStore = {
			getSshRemotes: () => [{ id: 'remote-1', remoteEnv: { TOKEN: 'from-remote' } }],
		};
		const execute = (overrides: Record<string, unknown> = {}) =>
			executeCueShell(createConfig({ sshRemoteConfig, sshStore, ...overrides }) as any);

		beforeEach(() => {
			runTurn.mockReset();
			installHostedLaunchGuard({
				sessions: () => [{ id: 'session-1', liftedTo: { peer: 'box', agentId: 'h1', at: 1 } }],
				hostedEnabled: () => true,
				runTurn,
			});
		});
		afterEach(() => {
			installHostedLaunchGuard(null);
			expect(mockSpawn).not.toHaveBeenCalled();
			expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
		});

		it('runs on the host, with text a stranger wrote kept out of the command line', async () => {
			runTurn.mockResolvedValue({
				status: 'completed',
				answer: '',
				shell: { exitCode: 3, stdout: 'out', stderr: 'err' },
			});
			const result = await execute({
				event: {
					...createEvent(),
					type: 'github.pull_request',
					payload: { number: 42, title: '$(rm -rf ~)' },
				},
				shellCommand: 'echo {{CUE_GH_TITLE}}',
			});

			expect(result).toMatchObject({ status: 'failed', exitCode: 3, stdout: 'out', stderr: 'err' });
			const { prompt, shell, querySource, timeoutMs } = runTurn.mock.calls[0][0];
			expect({ querySource, timeoutMs }).toEqual({ querySource: 'cue', timeoutMs: 30000 });
			expect(prompt).not.toContain('rm -rf');
			expect(Object.values(shell.env)).toContain('$(rm -rf ~)');
			expect(shell).toMatchObject({ cwd: '/projects/test', env: { TOKEN: 'from-remote' } });
		});

		it('reports a timeout on the host with the output so far', async () => {
			runTurn.mockResolvedValue({
				status: 'completed',
				answer: '',
				shell: { exitCode: null, stdout: 'half', stderr: '', timedOut: true },
			});
			expect(await execute()).toMatchObject({ status: 'timeout', stdout: 'half', exitCode: null });
		});

		it('fails with the reason when the host cannot run it, and runs it nowhere else', async () => {
			runTurn.mockResolvedValue({
				status: 'failed',
				error: 'Update Maestro on it.',
				started: false,
			});
			expect(await execute()).toMatchObject({
				status: 'failed',
				stderr: 'Update Maestro on it.',
				executionStarted: false,
			});
		});
	});

	describe('SSH remote execution', () => {
		const sshStore = { getSshRemotes: vi.fn(() => []) };
		const sshRemoteConfig = { enabled: true, remoteId: 'remote-1' };

		it('spawns ssh (no local shell) when the remote resolves', async () => {
			mockWrapSpawnWithSsh.mockResolvedValue({
				command: 'ssh',
				args: ['user@host', 'bash -c "echo hello"'],
				cwd: '/Users/local',
				customEnvVars: undefined,
				sshRemoteUsed: { id: 'remote-1', name: 'Server', host: 'host' },
			});

			const promise = executeCueShell(createConfig({ sshRemoteConfig, sshStore }) as any);
			await vi.advanceTimersByTimeAsync(0);

			expect(mockWrapSpawnWithSsh).toHaveBeenCalledWith(
				{ command: 'bash', args: ['-c', 'echo hello'], cwd: '/projects/test', customEnvVars: {} },
				sshRemoteConfig,
				sshStore
			);
			const [cmd, args, opts] = mockSpawn.mock.calls[0] as [string, string[], any];
			expect(cmd).toBe('ssh');
			expect(args).toEqual(['user@host', 'bash -c "echo hello"']);
			expect(opts.shell).toBe(false);
			expect(opts.cwd).toBe('/Users/local');

			mockChild.emit('close', 0);
			expect((await promise).status).toBe('completed');
		});

		it('fails the run without spawning locally when the remote is missing or disabled', async () => {
			// The real wrapper returns the unmodified local config in this case.
			mockWrapSpawnWithSsh.mockResolvedValue({
				command: 'bash',
				args: ['-c', 'echo hello'],
				cwd: '/projects/test',
				sshRemoteUsed: null,
			});
			const onLog = vi.fn();

			const result = await executeCueShell(
				createConfig({
					sshRemoteConfig: { enabled: true, remoteId: 'deleted-remote' },
					sshStore,
					onLog,
				}) as any
			);

			expect(mockSpawn).not.toHaveBeenCalled();
			expect(mockGetShellPath).not.toHaveBeenCalled();
			expect(result.status).toBe('failed');
			expect(result.exitCode).toBeNull();
			expect(result.stderr).toBe('remote "deleted-remote" could not be resolved');
			expect(onLog).toHaveBeenCalledWith(
				'error',
				expect.stringContaining('remote "deleted-remote" could not be resolved')
			);
		});

		it('fails the run and reports to Sentry when the wrapper throws', async () => {
			mockWrapSpawnWithSsh.mockRejectedValue(new Error('ssh binary missing'));

			const result = await executeCueShell(createConfig({ sshRemoteConfig, sshStore }) as any);

			expect(mockSpawn).not.toHaveBeenCalled();
			expect(result.status).toBe('failed');
			expect(result.stderr).toBe('SSH wrap error: ssh binary missing');
			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.any(Error),
				expect.objectContaining({ operation: 'cue:shell:sshWrap' })
			);
		});
	});
});

/**
 * A Grok pipeline's shell action, driven on the executor itself.
 * The owner is a Grok agent: the command still runs as a terminal child in
 * the owner's project root, never as a Grok turn, and carries the Cue query
 * source and no Grok env. A stop or a non-zero exit is never `completed`.
 */
describe('cue-shell-executor with a Grok owner', () => {
	const grokSession = (): SessionInfo => ({
		...createSession(),
		id: 'grok-1',
		name: 'Grok Reviewer',
		toolType: 'grok',
		cwd: '/work/grok',
		projectRoot: '/work/grok',
	});
	const grokConfig = (overrides: Record<string, unknown> = {}) =>
		createConfig({
			session: grokSession(),
			shellCommand: 'make check',
			subscription: createSubscription({ command: { mode: 'shell', shell: 'make check' } }),
			projectRoot: '/work/grok',
			...overrides,
		});

	beforeEach(() => {
		vi.clearAllMocks();
		mockIsWindows.mockReturnValue(false);
		vi.useFakeTimers();
		vi.stubEnv('GROK_HOME', '');
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.useRealTimers();
	});

	it('runs the command as a terminal child in the Grok project root with the Cue source and no Grok env', async () => {
		const promise = executeCueShell(grokConfig() as any);
		await vi.advanceTimersByTimeAsync(0);

		expect(mockSpawn).toHaveBeenCalledTimes(1);
		const [command, args, opts] = mockSpawn.mock.calls[0] as [
			string,
			string[],
			{ cwd: string; env: Record<string, string> },
		];
		expect(command).toBe('make check');
		expect(args).toEqual([]);
		expect(opts.cwd).toBe('/work/grok');
		expect(opts.env.MAESTRO_QUERY_SOURCE).toBe('cue');
		expect(opts.env.GROK_HOME ?? '').toBe('');
		expect(getProcessList()).toContainEqual(
			expect.objectContaining({ runId: 'run-1', toolType: 'terminal' })
		);

		mockChild.emit('close', 0);
		const result = await promise;
		expect(result).toMatchObject({ status: 'completed', sessionId: 'grok-1', exitCode: 0 });
		expect(getProcessList()).not.toContainEqual(expect.objectContaining({ runId: 'run-1' }));
	});

	it('a run already stopped, called on the executor directly, spawns nothing and lists nothing', async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await executeCueShell(grokConfig({ signal: controller.signal }) as any);
		expect(mockSpawn).not.toHaveBeenCalled();
		expect(result).toMatchObject({ status: 'stopped', exitCode: null, sessionId: 'grok-1' });
		expect(getProcessList()).not.toContainEqual(expect.objectContaining({ runId: 'run-1' }));
	});

	it('a non-zero exit or a stop mid-run is never completed', async () => {
		const failing = executeCueShell(grokConfig() as any);
		await vi.advanceTimersByTimeAsync(0);
		mockChild.stderr.emit('data', 'check failed\n');
		mockChild.emit('close', 3);
		expect(await failing).toMatchObject({
			status: 'failed',
			exitCode: 3,
			stderr: 'check failed\n',
		});

		const running = executeCueShell(grokConfig({ runId: 'run-2' }) as any);
		await vi.advanceTimersByTimeAsync(0);
		expect(stopProcess('run-2')).toBe(true);
		expect(mockChild.killed).toBe(true);
		mockChild.emit('close', null, 'SIGTERM');
		expect((await running).status).not.toBe('completed');
	});

	it('strips inherited caller identity env vars before spawning a shell action', async () => {
		vi.stubEnv('MAESTRO_CALLER_AGENT_ID', 'agent-from-parent');
		vi.stubEnv('MAESTRO_CALLER_TAB_ID', 'tab-from-parent');
		vi.stubEnv('MAESTRO_CALLER_AUTORUN_ID', 'autorun-from-parent');
		vi.stubEnv('MAESTRO_CALLER_RUN_PROOF_FILE', '/private/proof-from-parent');

		const promise = executeCueShell(grokConfig() as any);
		await vi.advanceTimersByTimeAsync(0);

		expect(mockSpawn).toHaveBeenCalledTimes(1);
		const [, , opts] = mockSpawn.mock.calls[0] as [
			string,
			string[],
			{ env: Record<string, string> },
		];
		expect(opts.env.MAESTRO_CALLER_AGENT_ID).toBeUndefined();
		expect(opts.env.MAESTRO_CALLER_TAB_ID).toBeUndefined();
		expect(opts.env.MAESTRO_CALLER_AUTORUN_ID).toBeUndefined();
		expect(opts.env.MAESTRO_CALLER_RUN_PROOF_FILE).toBeUndefined();

		mockChild.emit('close', 0);
		await promise;
	});
});
