/**
 * Tests for src/main/process-manager/spawners/PtySpawner.ts
 *
 * Key behaviors verified:
 * - Shell terminal: uses `shell` field with -l/-i flags (login+interactive)
 * - SSH terminal: when no `shell` is provided, uses `command`/`args` directly
 *   (this is the fix for SSH terminal tabs connecting to remote hosts)
 * - AI agent PTY: uses `command`/`args` directly (toolType !== 'terminal')
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { createRequire } from 'node:module';

// ── Mocks ──────────────────────────────────────────────────────────────────

const mockPtySpawn = vi.fn();
const mockPtyProcess = {
	pid: 99999,
	onData: vi.fn(),
	onExit: vi.fn(),
	write: vi.fn(),
	resize: vi.fn(),
	kill: vi.fn(),
};

vi.mock('node-pty', () => ({
	spawn: (...args: unknown[]) => {
		mockPtySpawn(...args);
		return mockPtyProcess;
	},
}));

vi.mock('../../../../main/utils/terminalFilter', () => ({
	stripControlSequences: vi.fn((data: string) => data),
}));

vi.mock('../../../../main/process-manager/utils/envBuilder', () => ({
	buildPtyTerminalEnv: vi.fn(() => ({ TERM: 'xterm-256color' })),
	buildChildProcessEnv: vi.fn(() => ({ PATH: '/usr/bin' })),
	collectMaestroEnvVars: vi.fn(() => ({})),
}));

vi.mock('../../../../shared/platformDetection', () => ({
	isWindows: vi.fn(() => false),
}));

vi.mock('../../../../main/process-manager/utils/pathResolver', () => ({
	resolveShellPath: vi.fn((shell: string) => shell),
}));

// ── Imports (after mocks) ──────────────────────────────────────────────────

import { PtySpawner } from '../../../../main/process-manager/spawners/PtySpawner';
import type { ManagedProcess, ProcessConfig } from '../../../../main/process-manager/types';
import { resolveShellPath } from '../../../../main/process-manager/utils/pathResolver';
import { isWindows } from '../../../../shared/platformDetection';
import { logger } from '../../../../main/utils/logger';

// ── Helpers ────────────────────────────────────────────────────────────────

function createTestContext() {
	const processes = new Map<string, ManagedProcess>();
	const emitter = new EventEmitter();
	const bufferManager = {
		emitDataBuffered: vi.fn(),
		flushDataBuffer: vi.fn(),
	};
	const spawner = new PtySpawner(processes, emitter, bufferManager as any);
	return { processes, emitter, bufferManager, spawner };
}

function createBaseConfig(overrides: Partial<ProcessConfig> = {}): ProcessConfig {
	return {
		sessionId: 'test-session',
		toolType: 'terminal',
		cwd: '/home/user',
		command: 'zsh',
		args: [],
		shell: 'zsh',
		...overrides,
	};
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('PtySpawner', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(isWindows).mockReturnValue(false);
		mockPtyProcess.onData.mockImplementation(() => {});
		mockPtyProcess.onExit.mockImplementation(() => {});
	});

	describe('shell terminal (toolType=terminal, shell provided)', () => {
		it('spawns the shell with -l -i flags', () => {
			const { spawner } = createTestContext();
			spawner.spawn(createBaseConfig({ shell: 'zsh' }));

			expect(mockPtySpawn).toHaveBeenCalledWith(
				'zsh',
				['-l', '-i'],
				expect.objectContaining({ name: 'xterm-256color' })
			);
		});

		it('appends custom shellArgs after -l -i', () => {
			const { spawner } = createTestContext();
			spawner.spawn(createBaseConfig({ shell: 'zsh', shellArgs: '--login --no-rcs' }));

			const [, args] = mockPtySpawn.mock.calls[0];
			expect(args[0]).toBe('-l');
			expect(args[1]).toBe('-i');
			expect(args).toContain('--login');
			expect(args).toContain('--no-rcs');
		});

		it('passes the entire one-shot script as a shell argument instead of typing it into stdin', () => {
			const { spawner } = createTestContext();
			const command = "read -rs -p 'Fixture prompt: ' answer\nprintf 'complete\\n'";
			spawner.spawn(createBaseConfig({ shell: 'bash', oneShotCommand: command }));

			expect(mockPtySpawn).toHaveBeenCalledWith(
				'bash',
				['-l', '-i', '-c', command],
				expect.objectContaining({ cwd: '/home/user' })
			);
		});

		it('preserves quotes and line breaks in the Windows PowerShell encoded command', () => {
			vi.mocked(isWindows).mockReturnValue(true);
			const { spawner } = createTestContext();
			const command = 'Read-Host "Input"\r\nWrite-Output "complete"';
			spawner.spawn(createBaseConfig({ shell: 'powershell.exe', oneShotCommand: command }));

			const [, args] = mockPtySpawn.mock.calls[0];
			expect(args).toEqual(['-EncodedCommand', expect.any(String)]);
			expect(Buffer.from(args[1], 'base64').toString('utf16le')).toBe(command);
		});

		it('passes a multiline script intact to Bash on WSL', () => {
			vi.mocked(isWindows).mockReturnValue(true);
			const { spawner } = createTestContext();
			const command = 'read -r answer\nprintf "%s\\n" "$answer"';
			spawner.spawn(createBaseConfig({ shell: 'wsl.exe', oneShotCommand: command }));

			expect(mockPtySpawn).toHaveBeenCalledWith(
				'wsl.exe',
				['--exec', 'bash', '-l', '-i', '-c', command],
				expect.anything()
			);
		});

		it.each([
			['echo complete', '', 'cmd.exe /d /s /c "echo complete"'],
			[
				String.raw`"C:\Program Files\Git\bin\git.exe" --version`,
				'/q',
				String.raw`cmd.exe /q /d /s /c ""C:\Program Files\Git\bin\git.exe" --version"`,
			],
		])('preserves %s in the Windows command line', (command, shellArgs, expected) => {
			vi.mocked(isWindows).mockReturnValue(true);
			const { spawner } = createTestContext();
			const { argsToCommandLine } = createRequire(import.meta.url)(
				'node-pty/lib/windowsPtyAgent'
			) as { argsToCommandLine: (file: string, args: string[] | string) => string };
			spawner.spawn(createBaseConfig({ shell: 'cmd.exe', shellArgs, oneShotCommand: command }));

			const [file, args] = mockPtySpawn.mock.calls[0];
			expect(argsToCommandLine(file, args)).toBe(expected);
		});

		it('rejects a multiline command before starting Windows Command Prompt', () => {
			vi.mocked(isWindows).mockReturnValue(true);
			const { spawner } = createTestContext();
			const result = spawner.spawn(
				createBaseConfig({ shell: 'cmd.exe', oneShotCommand: 'echo first\r\necho second' })
			);

			expect(result).toMatchObject({
				success: false,
				error: expect.stringContaining('Select PowerShell'),
			});
			expect(mockPtySpawn).not.toHaveBeenCalled();
		});

		it('returns success with pid from PTY process', () => {
			const { spawner } = createTestContext();
			const result = spawner.spawn(createBaseConfig({ shell: 'bash' }));

			expect(result.success).toBe(true);
			expect(result.pid).toBe(99999);
		});
	});

	it.each(['local', 'SSH', 'PowerShell'] as const)(
		'keeps a %s one-shot script out of process diagnostics',
		(mode) => {
			const debug = vi.spyOn(logger, 'debug');
			const error = vi.spyOn(logger, 'error');
			try {
				const script = 'echo private-fixture';
				const encodedScript = Buffer.from(script, 'utf16le').toString('base64');
				vi.mocked(isWindows).mockReturnValue(mode === 'PowerShell');
				const config = createBaseConfig({
					oneShotCommand: script,
					...(mode === 'PowerShell' && { shell: 'powershell.exe' }),
					...(mode === 'SSH' && { shell: undefined, command: 'ssh', args: ['fixture', script] }),
				});
				const { spawner, processes } = createTestContext();

				expect(spawner.spawn(config).success).toBe(true);
				expect(processes.get(config.sessionId)?.args).toBeUndefined();
				expect(JSON.stringify(debug.mock.calls)).not.toContain(script);
				expect(JSON.stringify(debug.mock.calls)).not.toContain(encodedScript);

				mockPtySpawn.mockImplementationOnce(() => {
					throw new Error(mode === 'PowerShell' ? encodedScript : script);
				});
				expect(spawner.spawn(config).success).toBe(false);
				expect(error).toHaveBeenCalled();
				expect(JSON.stringify(error.mock.calls)).not.toContain(script);
				expect(JSON.stringify(error.mock.calls)).not.toContain(encodedScript);
			} finally {
				debug.mockRestore();
				error.mockRestore();
			}
		}
	);

	describe('SSH terminal (toolType=terminal, no shell provided)', () => {
		it('uses command and args directly without -l/-i flags', () => {
			const { spawner } = createTestContext();
			spawner.spawn(
				createBaseConfig({
					shell: undefined,
					command: 'ssh',
					args: ['pedram@pedtome.example.com'],
				})
			);

			expect(mockPtySpawn).toHaveBeenCalledWith(
				'ssh',
				['pedram@pedtome.example.com'],
				expect.objectContaining({ name: 'xterm-256color' })
			);
		});

		it('passes through ssh args including -t flag and remote command', () => {
			const { spawner } = createTestContext();
			const sshArgs = ['-t', 'pedram@pedtome.example.com', 'cd "/project" && exec $SHELL'];
			spawner.spawn(
				createBaseConfig({
					shell: undefined,
					command: 'ssh',
					args: sshArgs,
				})
			);

			expect(mockPtySpawn).toHaveBeenCalledWith(
				'ssh',
				sshArgs,
				expect.objectContaining({ name: 'xterm-256color' })
			);
		});

		it("removes an SSH terminal's remote shell pid report from its output and keeps the pid", () => {
			const { emitter, processes, spawner } = createTestContext();
			const onData = vi.fn();
			emitter.on('data', onData);
			spawner.spawn(
				createBaseConfig({
					sessionId: 'sess-1-terminal-ssh',
					shell: undefined,
					command: 'ssh',
					args: ['-t', 'dev@host', 'exec "$SHELL" -l'],
					terminalSshRemote: {
						id: 'remote-1',
						name: 'Dev',
						host: 'host',
						port: 22,
						username: 'dev',
						privateKeyPath: '',
						enabled: true,
					},
				})
			);
			const onPtyData = mockPtyProcess.onData.mock.calls.at(-1)![0] as (data: string) => void;

			onPtyData('Last login: today\r\n\x1b]7737;maestro-shell-');
			onPtyData('pid=4242\x07dev@host:~$ ');

			// The first line names the computer being dialed, before ssh prints anything.
			expect(onData.mock.calls[0][1]).toContain('Connecting to Dev...');
			expect(
				onData.mock.calls
					.slice(1)
					.map((call) => call[1])
					.join('')
			).toBe('Last login: today\r\ndev@host:~$ ');
			const managed = processes.get('sess-1-terminal-ssh');
			expect(managed?.terminalSshRemote?.id).toBe('remote-1');
			expect(managed?.remoteShellPid).toBe(4242);
		});

		it.each([
			['before its shell started', '', true],
			['after its shell started', '\x1b]7737;maestro-shell-pid=4242\x07', undefined],
		])('says whether an SSH terminal ended %s', (_when, output, neverStarted) => {
			const { emitter, spawner } = createTestContext();
			const onExit = vi.fn();
			emitter.on('exit', onExit);
			spawner.spawn(
				createBaseConfig({
					sessionId: 'sess-1-terminal-ssh',
					shell: undefined,
					command: 'ssh',
					args: ['-t', 'dev@host', 'cd /gone && exec "$SHELL" -l'],
					terminalSshRemote: {
						id: 'remote-1',
						name: '',
						host: 'host',
						port: 22,
						username: 'dev',
						privateKeyPath: '',
						enabled: true,
					},
				})
			);
			mockPtyProcess.onData.mock.calls.at(-1)![0](output);
			mockPtyProcess.onExit.mock.calls.at(-1)![0]({ exitCode: 1, signal: undefined });

			expect(onExit).toHaveBeenCalledTimes(1);
			expect(onExit.mock.calls[0].slice(0, 2)).toEqual(['sess-1-terminal-ssh', 1]);
			expect(onExit.mock.calls[0][4]).toBe(neverStarted);
		});

		it('passes a pid-report-shaped sequence through untouched for a terminal with no remote', () => {
			const { emitter, processes, spawner } = createTestContext();
			const onData = vi.fn();
			emitter.on('data', onData);
			spawner.spawn(createBaseConfig({ sessionId: 'sess-1-terminal-local', shell: 'zsh' }));
			const onPtyData = mockPtyProcess.onData.mock.calls.at(-1)![0] as (data: string) => void;
			const sequence = '\x1b]7737;maestro-shell-pid=4242\x07';

			onPtyData(sequence);

			expect(onData).toHaveBeenCalledWith('sess-1-terminal-local', sequence);
			expect(processes.get('sess-1-terminal-local')?.remoteShellPid).toBeUndefined();
		});

		it('passes through ssh args with -i and -p flags', () => {
			const { spawner } = createTestContext();
			const sshArgs = ['-i', '/home/user/.ssh/id_rsa', '-p', '2222', 'pedram@pedtome.example.com'];
			spawner.spawn(
				createBaseConfig({
					shell: undefined,
					command: 'ssh',
					args: sshArgs,
				})
			);

			const [cmd, args] = mockPtySpawn.mock.calls[0];
			expect(cmd).toBe('ssh');
			expect(args).toEqual(sshArgs);
			// Must NOT contain -l or -i (shell flags)
			expect(args).not.toContain('-l');
		});

		it('returns success with pid from PTY process', () => {
			const { spawner } = createTestContext();
			const result = spawner.spawn(
				createBaseConfig({
					shell: undefined,
					command: 'ssh',
					args: ['user@remote.example.com'],
				})
			);

			expect(result.success).toBe(true);
			expect(result.pid).toBe(99999);
		});
	});

	describe('Windows shell resolution', () => {
		it('resolves shell ID to executable via resolveShellPath', () => {
			vi.mocked(isWindows).mockReturnValueOnce(true);
			vi.mocked(resolveShellPath).mockReturnValueOnce('powershell.exe');

			const { spawner } = createTestContext();
			spawner.spawn(createBaseConfig({ shell: 'powershell' }));

			expect(resolveShellPath).toHaveBeenCalledWith('powershell');
			expect(mockPtySpawn).toHaveBeenCalledWith(
				'powershell.exe',
				[],
				expect.objectContaining({ name: 'xterm-256color' })
			);
		});
	});

	describe('AI agent PTY (toolType !== terminal)', () => {
		it('uses command and args directly regardless of shell field', () => {
			const { spawner } = createTestContext();
			spawner.spawn(
				createBaseConfig({
					toolType: 'claude-code',
					command: 'claude',
					args: ['--print'],
					shell: 'zsh',
				})
			);

			expect(mockPtySpawn).toHaveBeenCalledWith(
				'claude',
				['--print'],
				expect.objectContaining({ name: 'xterm-256color' })
			);
		});
	});

	describe('process registration', () => {
		it('registers the managed process by sessionId', () => {
			const { spawner, processes } = createTestContext();
			spawner.spawn(createBaseConfig({ sessionId: 'my-session', shell: 'zsh' }));

			expect(processes.has('my-session')).toBe(true);
			expect(processes.get('my-session')?.pid).toBe(99999);
		});

		it('records terminal identity independently of the PTY transport', () => {
			const { spawner, processes } = createTestContext();

			// Shell terminal
			spawner.spawn(createBaseConfig({ sessionId: 'shell-session', shell: 'zsh' }));
			expect(processes.get('shell-session')?.isTerminal).toBe(true);

			// SSH terminal
			spawner.spawn(
				createBaseConfig({
					sessionId: 'ssh-session',
					shell: undefined,
					command: 'ssh',
					args: ['host'],
				})
			);
			expect(processes.get('ssh-session')?.isTerminal).toBe(true);

			// AI agent that requires a PTY
			spawner.spawn(
				createBaseConfig({
					sessionId: 'agent-pty-session',
					toolType: 'claude-code',
					command: 'claude',
					args: [],
					shell: undefined,
				})
			);
			expect(processes.get('agent-pty-session')?.isTerminal).toBe(false);
		});
	});

	describe('exit ownership', () => {
		it('releases an AI process before notifying synchronous replay listeners', () => {
			const { spawner, processes, emitter } = createTestContext();
			const config = createBaseConfig({
				sessionId: 'agent-pty-session',
				toolType: 'claude-code',
				command: 'claude',
				shell: undefined,
			});

			spawner.spawn(config);
			const exitingProcess = processes.get(config.sessionId);
			const onExit = mockPtyProcess.onExit.mock.calls[0][0];
			emitter.on('exit', () => spawner.spawn(config));

			expect(() => onExit({ exitCode: 0, signal: 0 })).not.toThrow();
			expect(processes.get(config.sessionId)).not.toBe(exitingProcess);
		});

		it('ignores an exit from a stale terminal generation', () => {
			const { spawner, processes, emitter } = createTestContext();
			const config = createBaseConfig({ sessionId: 'restarted-terminal' });
			const exitListener = vi.fn();
			emitter.on('exit', exitListener);

			spawner.spawn(config);
			const staleOnExit = mockPtyProcess.onExit.mock.calls[0][0];
			spawner.spawn(config);
			const replacement = processes.get(config.sessionId);

			staleOnExit({ exitCode: 0, signal: 0 });

			expect(processes.get(config.sessionId)).toBe(replacement);
			expect(exitListener).not.toHaveBeenCalled();
		});

		it('emits exit when an explicit kill already removed the process entry', () => {
			const { spawner, processes, emitter } = createTestContext();
			const config = createBaseConfig({ sessionId: 'killed-terminal' });
			const exitListener = vi.fn();
			emitter.on('exit', exitListener);

			spawner.spawn(config);
			const onExit = mockPtyProcess.onExit.mock.calls[0][0];
			processes.delete(config.sessionId);

			onExit({ exitCode: 143, signal: 15 });

			expect(exitListener).toHaveBeenCalledWith(config.sessionId, 143, 15);
		});
	});

	// Regression (issue #1044): ProcessManager.spawn() kills whatever holds a
	// sessionId before registering the replacement under the same key. A late
	// exit from the killed PTY must not be reported as the successor dying, and
	// must not delete the successor's tracking entry.
	describe('late events from a superseded generation', () => {
		function spawnTwoGenerations() {
			const ctx = createTestContext();
			const config = createBaseConfig({ sessionId: 'reused-session', shell: 'zsh' });

			ctx.spawner.spawn(config);
			const firstOnData = mockPtyProcess.onData.mock.calls[0][0] as (data: string) => void;
			const firstOnExit = mockPtyProcess.onExit.mock.calls[0][0] as (e: {
				exitCode: number;
				signal?: number;
			}) => void;

			// The predecessor is killed (map entry dropped) and the successor takes
			// over the same key.
			ctx.processes.delete(config.sessionId);
			ctx.spawner.spawn(config);

			return {
				...ctx,
				config,
				firstOnData,
				firstOnExit,
				second: ctx.processes.get('reused-session'),
			};
		}

		it('ignores a late exit from the superseded PTY', () => {
			const { emitter, processes, firstOnExit, second } = spawnTwoGenerations();
			const onExit = vi.fn();
			emitter.on('exit', onExit);

			firstOnExit({ exitCode: 143, signal: 15 });

			expect(onExit).not.toHaveBeenCalled();
			expect(processes.get('reused-session')).toBe(second);
		});

		it('ignores late data from the superseded PTY', () => {
			const { emitter, bufferManager, firstOnData } = spawnTwoGenerations();
			const onData = vi.fn();
			emitter.on('data', onData);

			firstOnData('stale terminal output');

			expect(onData).not.toHaveBeenCalled();
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
		});

		it('emits live PTY data directly on emitter without redundant 50ms DataBufferManager delay', () => {
			const { emitter, bufferManager, spawner } = createTestContext();
			const onData = vi.fn();
			emitter.on('data', onData);

			spawner.spawn(createBaseConfig({ sessionId: 'sess-1-terminal-tab-1', shell: 'zsh' }));
			const onPtyData = mockPtyProcess.onData.mock.calls.at(-1)![0] as (data: string) => void;

			onPtyData('echo hi\r\n');

			expect(onData).toHaveBeenCalledWith('sess-1-terminal-tab-1', 'echo hi\r\n');
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
		});

		it('still reports exit for the current generation', () => {
			const { emitter, processes, spawner } = createTestContext();
			spawner.spawn(createBaseConfig({ sessionId: 'live-session', shell: 'zsh' }));
			const onPtyExit = mockPtyProcess.onExit.mock.calls.at(-1)![0] as (e: {
				exitCode: number;
				signal?: number;
			}) => void;
			const onExit = vi.fn();
			emitter.on('exit', onExit);

			onPtyExit({ exitCode: 0, signal: undefined });

			expect(onExit).toHaveBeenCalledWith('live-session', 0, undefined);
			expect(processes.has('live-session')).toBe(false);
		});
	});

	// Regression: `flushDataBuffer()` and the `exit` emit below are both
	// synchronous, and EventEmitter runs listeners in-line. If a listener on
	// either event re-spawns this session id (e.g. a Cue completion chain
	// reacting to output) before this callback finishes, the trailing cleanup
	// must not delete the successor's fresh entry.
	describe('successor spawned synchronously during the final flush', () => {
		it('does not emit exit or untrack the successor', () => {
			const { emitter, processes, bufferManager, spawner } = createTestContext();
			const config = createBaseConfig({ sessionId: 'reused-session', shell: 'zsh' });

			spawner.spawn(config);
			const onExit = mockPtyProcess.onExit.mock.calls[0][0] as (e: {
				exitCode: number;
				signal?: number;
			}) => void;
			const predecessor = processes.get('reused-session');

			let successor: ManagedProcess | undefined;
			bufferManager.flushDataBuffer.mockImplementation((sid: string) => {
				// Simulate a listener on 'data' re-spawning the session while the
				// flush is still running.
				spawner.spawn(config);
				successor = processes.get(sid);
			});

			const onExitEvent = vi.fn();
			emitter.on('exit', onExitEvent);

			onExit({ exitCode: 143, signal: 15 });

			expect(onExitEvent).not.toHaveBeenCalled();
			expect(successor).toBeDefined();
			expect(successor).not.toBe(predecessor);
			expect(processes.get('reused-session')).toBe(successor);
		});
	});
});
