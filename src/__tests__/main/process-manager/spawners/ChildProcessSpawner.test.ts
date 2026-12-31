/**
 * Tests for src/main/process-manager/spawners/ChildProcessSpawner.ts
 *
 * These tests verify the isStreamJsonMode detection logic which determines
 * whether output should be processed as JSON lines or raw text.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import * as nodeFs from 'fs';
import * as nodeOs from 'os';
import * as nodePath from 'path';
import { existsSync, readFileSync, unlinkSync } from 'fs';

// ── Mocks ──────────────────────────────────────────────────────────────────

// Create mock spawn function at module level (before vi.mock hoisting)
const mockSpawn = vi.fn();

// Track created managed processes for verification
let mockChildProcess: any;

function createMockChildProcess() {
	return {
		pid: 12345,
		stdout: Object.assign(new EventEmitter(), { setEncoding: vi.fn(), destroy: vi.fn() }),
		stderr: Object.assign(new EventEmitter(), { setEncoding: vi.fn(), destroy: vi.fn() }),
		stdin: { write: vi.fn(), end: vi.fn(), on: vi.fn() },
		on: vi.fn(),
		unref: vi.fn(),
		killed: false,
		exitCode: null,
	};
}

// Mock child_process before imports - wrap in function to avoid hoisting issues
vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	return { ...actual, writeFileSync: vi.fn() };
});

vi.mock('child_process', async (importOriginal) =>
	(await import('../../../helpers/mockChildProcess')).createPartialChildProcessMock(
		importOriginal,
		{ spawn: (...args: unknown[]) => mockSpawn(...args) }
	)
);

vi.mock('../../../../main/parsers', () => ({
	createOutputParser: vi.fn(() => ({
		agentId: 'claude-code',
		parseJsonLine: vi.fn(),
		extractUsage: vi.fn(),
		extractSessionId: vi.fn(),
		extractSlashCommands: vi.fn(),
		isResultMessage: vi.fn(),
		detectErrorFromLine: vi.fn(),
		detectErrorFromExit: vi.fn(() => null),
	})),
}));

vi.mock('../../../../main/agents', () => ({
	getAgentCapabilities: vi.fn(() => ({
		supportsStreamJsonInput: true,
	})),
}));

vi.mock('../../../../main/process-manager/utils/envBuilder', () => ({
	buildChildProcessEnv: vi.fn(() => ({ PATH: '/usr/bin' })),
	collectMaestroEnvVars: vi.fn(() => ({})),
}));

vi.mock('../../../../main/process-manager/utils/imageUtils', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/process-manager/utils/imageUtils')>()),
	saveImageToTempFile: vi.fn(),
	savePromptToTempFile: vi.fn(() => 'C:\\tmp\\maestro-prompt-1.md'),
	cleanupTempFiles: vi.fn(),
	buildImagePromptPrefix: vi.fn((paths: string[]) => {
		if (paths.length === 0) return '';
		return `[Attached images: ${paths.join(', ')}]\n\n`;
	}),
}));

vi.mock('../../../../main/process-manager/utils/streamJsonBuilder', () => ({
	buildStreamJsonMessage: vi.fn(() => '{"type":"message"}'),
}));

vi.mock('../../../../main/process-manager/utils/shellEscape', () => ({
	escapeArgsForShell: vi.fn((args) => args),
	isPowerShellShell: vi.fn(() => false),
}));

// Default to non-Windows; individual tests opt into Windows via mockReturnValue(true).
vi.mock('../../../../shared/platformDetection', () => ({
	isWindows: vi.fn(() => false),
	isMacOS: vi.fn(() => false),
	isLinux: vi.fn(() => false),
}));

// ── Imports (after mocks) ──────────────────────────────────────────────────

import { ChildProcessSpawner } from '../../../../main/process-manager/spawners/ChildProcessSpawner';
import type { ManagedProcess, ProcessConfig } from '../../../../main/process-manager/types';
import { getAgentCapabilities } from '../../../../main/agents';
import { buildChildProcessEnv } from '../../../../main/process-manager/utils/envBuilder';
import { buildStreamJsonMessage } from '../../../../main/process-manager/utils/streamJsonBuilder';
import {
	saveImageToTempFile,
	savePromptToTempFile,
	cleanupTempFiles,
} from '../../../../main/process-manager/utils/imageUtils';
import * as fs from 'fs';
import { ProcessManager } from '../../../../main/process-manager/ProcessManager';

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('../../../../main/process-manager/utils/spawnCwd', () => ({
	unusableCwdReason: () => null,
}));
vi.mock('../../../../main/process-manager/utils/childProcessInfo', () => ({
	isPidAlive: vi.fn(() => false),
}));
vi.mock('../../../../main/coworking/coworking-socket-path', () => ({
	getBridgeSocketPath: () => '/tmp/maestro-test-coworking.sock',
}));
// The restart record of durable SSH turns, in memory (the real one writes to userData).
const durableRecords = vi.hoisted(() => new Map<string, any>());
vi.mock('../../../../main/process-manager/durable-turn-records', () => ({
	noteDurableTurn: vi.fn((record: any) => durableRecords.set(record.sessionId, record)),
	forgetDurableTurn: vi.fn((sessionId: string, dir: string) => {
		if (durableRecords.get(sessionId)?.dir === dir) durableRecords.delete(sessionId);
	}),
	updateDurableTurn: vi.fn((record: any) => {
		if (durableRecords.get(record.sessionId)?.dir === record.dir)
			durableRecords.set(record.sessionId, record);
		return true;
	}),
	recordedDurableTurns: vi.fn(() => [...durableRecords.values()]),
	// The timer is tested with the records; here a test calls its write itself.
	keepDurableOffsetsCurrent: vi.fn(),
}));
import { keepDurableOffsetsCurrent } from '../../../../main/process-manager/durable-turn-records';
import { isPidAlive } from '../../../../main/process-manager/utils/childProcessInfo';
import { createOutputParser } from '../../../../main/parsers';
import { isWindows } from '../../../../shared/platformDetection';
import { getAgentDefinition } from '../../../../main/agents/definitions';
import { getAgentCapabilities as getRealAgentCapabilities } from '../../../../main/agents/capabilities';
import { logger } from '../../../../main/utils/logger';
import * as copilotShutdownWaiter from '../../../../main/process-manager/CopilotShutdownWaiter';
import * as supervisor from '../../../../shared/maestro-lib/control/agent-process-supervisor';
import {
	CODEX_STARTUP_TIMEOUT_MS,
	HEADLESS_IDLE_PROFILE,
} from '../../../../shared/plugins/headless-agent-timeouts';
import * as turnRunner from '../../../../shared/maestro-lib/run/start-turn';
import * as agentDefinitions from '../../../../main/agents/definitions';
import * as sentry from '../../../../main/utils/sentry';
import { POSIX_PROMPT_ARGV_MAX_BYTES } from '../../../../shared/maestro-lib/launch/prompt-delivery';
import {
	__resetPendingRemoteReapsForTest,
	PRE_LAUNCH_REAP_REFUSED_EXIT_CODE,
	reapRemoteAgent,
	takePendingRemoteReaps,
	withRemotePidRecord,
} from '../../../../main/utils/ssh-remote-signal';
import { StdoutHandler } from '../../../../main/process-manager/handlers/StdoutHandler';
import { DURABLE_STDOUT_START } from '../../../../shared/maestro-lib/control/ssh-durable-turn';
// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * The child's event handlers by name, keeping the FIRST registration of each.
 * `close` and `exit` also get listeners from the stdio watchdog, registered
 * after the spawner's own, and a plain Map would keep those instead.
 */
function childHandlers(child: { on: { mock: { calls: unknown[][] } } }): Map<string, Function> {
	const handlers = new Map<string, Function>();
	for (const [event, fn] of child.on.mock.calls as [string, Function][]) {
		if (!handlers.has(event)) handlers.set(event, fn);
	}
	return handlers;
}

function createTestContext() {
	const processes = new Map<string, ManagedProcess>();
	const emitter = new EventEmitter();
	const bufferManager = {
		emitDataBuffered: vi.fn(),
		flushDataBuffer: vi.fn(),
	};

	const spawner = new ChildProcessSpawner(processes, emitter, bufferManager as any);

	return { processes, emitter, bufferManager, spawner };
}

const CLAUDE_DEFAULT_ARGS = [
	'--print',
	'--verbose',
	'--output-format',
	'stream-json',
	'--dangerously-skip-permissions',
];

const SSH_STDIN_ARGS = [
	'-o',
	'BatchMode=yes',
	'user@host',
	'/bin/bash',
	'--norc',
	'--noprofile',
	'-s',
];

function createBaseConfig(overrides: Partial<ProcessConfig> = {}): ProcessConfig {
	return {
		sessionId: 'test-session',
		toolType: 'claude-code',
		cwd: '/tmp/test',
		command: 'claude',
		args: ['--print'],
		...overrides,
	};
}

function makeDurableRecord(overrides: Record<string, unknown> = {}) {
	return {
		sessionId: 'agent-1-ai-tab-1',
		toolType: 'claude-code',
		cwd: '/tmp/test',
		sshCommand: '/usr/bin/ssh',
		sshArgs: SSH_STDIN_ARGS,
		dir: '/tmp/maestro-turn-0b5c6a52-4bb4-4f6f-8f0e-1f2a3b4c5d6e',
		pidFile: '/tmp/maestro-agent-0b5c6a52-4bb4-4f6f-8f0e-1f2a3b4c5d6e.pid',
		outOffset: 0,
		errOffset: 0,
		isStreamJsonMode: true,
		isBatchMode: true,
		startTime: 1,
		...overrides,
	};
}

function spawnWith(overrides: Partial<ProcessConfig> = {}) {
	const ctx = createTestContext();
	const config = createBaseConfig(overrides);
	const result = ctx.spawner.spawn(config);
	const call = mockSpawn.mock.calls.at(-1);
	return {
		...ctx,
		config,
		result,
		proc: ctx.processes.get(config.sessionId),
		spawnCommand: call?.[0] as string,
		spawnArgs: call?.[1] as string[],
		spawnOptions: call?.[2] as { shell?: boolean | string },
	};
}

async function useRealPromptFiles(): Promise<void> {
	const [actualUtils, actualFs] = await Promise.all([
		vi.importActual('../../../../main/process-manager/utils/imageUtils'),
		vi.importActual('fs'),
	]);
	vi.mocked(savePromptToTempFile).mockImplementation(actualUtils.savePromptToTempFile);
	vi.mocked(fs.writeFileSync).mockImplementation(actualFs.writeFileSync);
	vi.mocked(cleanupTempFiles).mockImplementation(actualUtils.cleanupTempFiles);
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('ChildProcessSpawner', () => {
	describe('ProcessManager stale-entry cleanup', () => {
		it('cleans predecessor temp files before replacing a stale agent without close callbacks', () => {
			vi.mocked(isPidAlive).mockReturnValue(false);
			const manager = new ProcessManager();
			manager.spawn(createBaseConfig({ prompt: 'first turn' }));
			const predecessor = manager.get('test-session')!;
			predecessor.tempFiles = ['/tmp/old-image.png', '/tmp/old-prompt.md'];
			vi.mocked(cleanupTempFiles).mockImplementationOnce((files) => {
				expect(files).toEqual(['/tmp/old-image.png', '/tmp/old-prompt.md']);
				expect(mockSpawn).toHaveBeenCalledTimes(1);
			});
			manager.spawn(createBaseConfig({ prompt: 'second turn' }));
			expect(cleanupTempFiles).toHaveBeenCalledExactlyOnceWith([
				'/tmp/old-image.png',
				'/tmp/old-prompt.md',
			]);
			expect(manager.get('test-session')).not.toBe(predecessor);
			const successor = manager.get('test-session')!;
			successor.tempFiles = ['/tmp/new-prompt.md'];
			const close = (predecessor.childProcess!.on as ReturnType<typeof vi.fn>).mock.calls.find(
				([event]) => event === 'close'
			)![1];
			close(0);
			expect(cleanupTempFiles).toHaveBeenCalledTimes(1);
			expect(successor.tempFiles).toEqual(['/tmp/new-prompt.md']);
		});

		it('never reclaims a durable SSH turn restored at launch: a second writer is refused until it settles', () => {
			vi.mocked(isPidAlive).mockReturnValue(false);
			durableRecords.set(
				'test-session',
				makeDurableRecord({
					sessionId: 'test-session',
					sshArgs: ['me@host', '/bin/bash', '--norc', '--noprofile', '-s'],
				})
			);
			try {
				const manager = new ProcessManager();
				expect(manager.restoreRecordedDurableTurns()).toBe(1);
				const restored = manager.get('test-session')!;
				// No ssh yet and pid -1: the window before the reattach starts.
				expect(restored.pid).toBe(-1);
				expect(() => manager.spawn(createBaseConfig({ prompt: 'second writer' }))).toThrow();
				expect(mockSpawn).not.toHaveBeenCalled();
				expect(manager.get('test-session')).toBe(restored);
			} finally {
				durableRecords.clear();
			}
		});
	});

	describe('prompt temp file creation', () => {
		it('creates distinct exclusive image files for sessions sharing a timestamp and image index', async () => {
			const actual = await vi.importActual<
				typeof import('../../../../main/process-manager/utils/imageUtils')
			>('../../../../main/process-manager/utils/imageUtils');
			// The file is created exclusively (`wx`, owner-only), then written through its descriptor.
			let nextFd = 40;
			const open = vi.spyOn(fs, 'openSync').mockImplementation(() => nextFd++);
			const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
			vi.spyOn(fs, 'closeSync').mockImplementation(() => undefined);
			vi.spyOn(Date, 'now').mockReturnValue(123456);
			try {
				const first = actual.saveImageToTempFile('data:image/png;base64,YQ==', 0);
				const second = actual.saveImageToTempFile('data:image/png;base64,Yg==', 0);
				expect(first).not.toBeNull();
				expect(second).not.toBe(first);
				expect(open).toHaveBeenCalledWith(first, 'wx', 0o600);
				expect(open).toHaveBeenCalledWith(second, 'wx', 0o600);
				expect(write).toHaveBeenCalledWith(40, Buffer.from('a'));
				expect(write).toHaveBeenCalledWith(41, Buffer.from('b'));
			} finally {
				vi.restoreAllMocks();
			}
		});

		it('creates distinct exclusive files for consecutive prompts in the same millisecond', async () => {
			const actual = await vi.importActual<
				typeof import('../../../../main/process-manager/utils/imageUtils')
			>('../../../../main/process-manager/utils/imageUtils');
			const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
			vi.spyOn(Date, 'now').mockReturnValue(123456);
			try {
				const first = actual.savePromptToTempFile('first');
				const second = actual.savePromptToTempFile('second');
				expect(first).not.toBeNull();
				expect(second).not.toBe(first);
				expect(write).toHaveBeenCalledWith(first, 'first', {
					encoding: 'utf8',
					mode: 0o600,
					flag: 'wx',
				});
				expect(write).toHaveBeenCalledWith(second, 'second', {
					encoding: 'utf8',
					mode: 0o600,
					flag: 'wx',
				});
			} finally {
				vi.restoreAllMocks();
			}
		});

		it('retries an exclusive prompt-file collision without overwriting the existing file', async () => {
			const actual = await vi.importActual<
				typeof import('../../../../main/process-manager/utils/imageUtils')
			>('../../../../main/process-manager/utils/imageUtils');
			const write = vi
				.spyOn(fs, 'writeFileSync')
				.mockImplementationOnce(() => {
					throw Object.assign(new Error('exists'), { code: 'EEXIST' });
				})
				.mockImplementation(() => undefined);
			try {
				const file = actual.savePromptToTempFile('prompt');
				expect(file).not.toBeNull();
				expect(write).toHaveBeenCalledTimes(2);
				expect(write.mock.calls[0][0]).not.toBe(write.mock.calls[1][0]);
				expect(write.mock.calls[1]).toEqual([
					file,
					'prompt',
					{
						encoding: 'utf8',
						mode: 0o600,
						flag: 'wx',
					},
				]);
			} finally {
				vi.restoreAllMocks();
			}
		});
	});

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(savePromptToTempFile).mockReturnValue('C:\\tmp\\maestro-prompt-1.md');
		vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
		vi.mocked(cleanupTempFiles).mockImplementation(() => undefined);
		// Setup mock spawn to return a fresh mock child process
		mockSpawn.mockImplementation(() => {
			mockChildProcess = createMockChildProcess();
			return mockChildProcess;
		});
	});

	it.each([
		{ args: ['exec'], prompt: 'prompt' },
		{ args: [], sshStdinScript: 'script' },
	])('uses startup and idle budgets without a desktop Codex lifetime ceiling', (config) => {
		vi.useFakeTimers();
		const spy = vi.spyOn(supervisor, 'superviseAgentProcess');
		try {
			const { spawner } = createTestContext();
			expect(
				spawner.spawn(createBaseConfig({ toolType: 'codex', command: 'codex', ...config })).success
			).toBe(true);
			expect(spy).toHaveBeenCalledOnce();
			expect(spy.mock.calls[0][1]).toMatchObject({
				startupMs: CODEX_STARTUP_TIMEOUT_MS,
				idle: HEADLESS_IDLE_PROFILE,
			});
			expect(spy.mock.calls[0][1].timeoutMs).toBeUndefined();
		} finally {
			spy.mock.results[0]?.value?.dispose();
			spy.mockRestore();
			vi.useRealTimers();
		}
	});

	describe('isStreamJsonMode detection', () => {
		it.each<{
			label: string;
			overrides: Partial<ProcessConfig>;
			noParser?: boolean;
			expectedStreamJson: boolean;
			expectedBatch?: boolean;
		}>([
			{
				label: 'should enable stream-json mode when args contain "stream-json"',
				overrides: { args: ['--output-format', 'stream-json'] },
				expectedStreamJson: true,
			},
			{
				label: 'should enable stream-json mode when args contain "--json"',
				overrides: { args: ['--json'] },
				expectedStreamJson: true,
			},
			{
				label: 'should enable stream-json mode when args contain "--format" and "json"',
				overrides: { args: ['--format', 'json'] },
				expectedStreamJson: true,
			},
			{
				label: 'should enable stream-json mode when args contain "--output-format" and "json"',
				overrides: {
					toolType: 'copilot-cli',
					command: 'copilot',
					args: ['--output-format', 'json'],
					prompt: 'test prompt',
				},
				expectedStreamJson: true,
				expectedBatch: true,
			},
			{
				label: 'should enable stream-json mode when sendPromptViaStdin is true',
				overrides: { args: ['--print'], sendPromptViaStdin: true, prompt: 'test prompt' },
				expectedStreamJson: true,
			},
			{
				label: 'should NOT enable stream-json mode when sendPromptViaStdinRaw is true (no parser)',
				overrides: {
					toolType: 'terminal',
					command: 'bash',
					args: [],
					sendPromptViaStdinRaw: true,
					prompt: 'test prompt',
				},
				noParser: true,
				expectedStreamJson: false,
			},
			{
				label: 'should enable stream-json mode when sshStdinScript is provided',
				overrides: {
					args: ['-o', 'BatchMode=yes', 'user@host', '/bin/bash'],
					sshStdinScript: 'export PATH="$HOME/.local/bin:$PATH"\ncd /project\nexec claude --print',
				},
				expectedStreamJson: true,
			},
			{
				label: 'should NOT enable stream-json mode for plain args without JSON flags (no parser)',
				overrides: { toolType: 'terminal', command: 'bash', args: ['-l'] },
				noParser: true,
				expectedStreamJson: false,
			},
			{
				label: 'should enable stream-json mode when images are provided with prompt',
				overrides: {
					args: ['--print'],
					images: ['data:image/png;base64,abc123'],
					prompt: 'describe this image',
				},
				expectedStreamJson: true,
			},
		])('$label', ({ overrides, noParser, expectedStreamJson, expectedBatch }) => {
			if (noParser) vi.mocked(createOutputParser).mockReturnValueOnce(null);
			const { proc } = spawnWith(overrides);
			expect(proc?.isStreamJsonMode).toBe(expectedStreamJson);
			if (expectedBatch !== undefined) expect(proc?.isBatchMode).toBe(expectedBatch);
		});

		it('treats --resume=<id> as a resumed session when building env', () => {
			spawnWith({
				toolType: 'copilot-cli',
				command: 'copilot',
				args: ['--output-format', 'json', '--resume=session-123'],
				prompt: 'continue',
			});

			expect(buildChildProcessEnv).toHaveBeenCalledWith(
				undefined,
				true,
				undefined,
				undefined,
				undefined
			);
		});
	});

	describe('isBatchMode detection', () => {
		it.each([
			['should enable batch mode when prompt is provided', 'test prompt', true],
			['should NOT enable batch mode when no prompt is provided', undefined, false],
		])('%s', (_label, prompt, expected) => {
			expect(spawnWith({ prompt }).proc?.isBatchMode).toBe(expected);
		});
	});

	// MAESTRO-153: a wizard prompt carrying a NUL byte made Node refuse the spawn
	// ("The argument 'args[4]' must be a string without null bytes").
	describe('NUL bytes in arguments', () => {
		it('drops them from the prompt and every other argument before spawning', () => {
			const { result, spawnArgs } = spawnWith({
				args: ['--print', '--append-system-prompt', 'sys\0tem'],
				prompt: 'Conductor\0 Profile\0',
			});

			expect(result.success).toBe(true);
			expect(spawnArgs.some((arg) => arg.includes('\0'))).toBe(false);
			expect(spawnArgs).toContain('system');
			expect(spawnArgs).toContain('Conductor Profile');
		});

		it('leaves arguments without NUL bytes untouched', () => {
			expect(spawnWith({ args: ['--print'], prompt: 'plain' }).spawnArgs).toEqual([
				'--print',
				'--',
				'plain',
			]);
		});
	});

	describe('prompt too long for argv on Linux/macOS (MAESTRO-VR)', () => {
		const longPrompt = 'x'.repeat(POSIX_PROMPT_ARGV_MAX_BYTES + 1);
		const stdinCapable = { supportsStreamJsonInput: false, supportsPromptViaStdin: true } as any;
		const spawnAgy = (prompt: string) => {
			const agy = getAgentDefinition('antigravity')!;
			vi.mocked(getAgentCapabilities).mockReturnValueOnce(getRealAgentCapabilities('antigravity'));
			return spawnWith({
				toolType: 'antigravity',
				command: 'agy',
				args: [...agy.jsonOutputArgs!],
				promptArgs: agy.promptArgs,
				prompt,
			});
		};

		it('sends a prompt past the limit over stdin instead of argv', () => {
			vi.mocked(getAgentCapabilities).mockReturnValueOnce(stdinCapable);
			const { result, spawnArgs } = spawnWith({ prompt: longPrompt });

			expect(result.success).toBe(true);
			expect(spawnArgs).toEqual(['--print']);
			expect(mockChildProcess.stdin.write).toHaveBeenCalledWith(longPrompt, expect.any(Function));
			expect(mockChildProcess.stdin.end).toHaveBeenCalled();
		});

		it('sends an over-long Antigravity prompt as its stream-json stdin line', () => {
			const { spawnArgs } = spawnAgy(longPrompt);

			expect(spawnArgs).toEqual([
				'--output-format',
				'stream-json',
				'--input-format',
				'stream-json',
			]);
			expect(mockChildProcess.stdin.write).toHaveBeenCalledExactlyOnceWith(
				JSON.stringify({ event: 'user', message: { content: longPrompt } }) + '\n',
				expect.any(Function)
			);
		});

		it('keeps a short Antigravity prompt on `-p`', () => {
			expect(spawnAgy('short').spawnArgs).toEqual([
				'--output-format',
				'stream-json',
				'-p',
				'short',
			]);
			expect(mockChildProcess.stdin.write).not.toHaveBeenCalled();
		});

		it.each<{
			label: string;
			caps: any;
			overrides: Partial<ProcessConfig>;
			expectedPrompt: string;
		}>([
			{
				label: 'keeps a prompt under the limit in argv',
				caps: stdinCapable,
				overrides: { toolType: 'codex', command: 'codex', prompt: 'short' },
				expectedPrompt: 'short',
			},
			{
				label: 'keeps the prompt in argv for an agent that does not read stdin',
				caps: { supportsStreamJsonInput: false, supportsPromptViaStdin: false },
				overrides: { toolType: 'omp', command: 'omp', prompt: longPrompt },
				expectedPrompt: longPrompt,
			},
			{
				label: 'leaves an SSH spawn alone',
				caps: stdinCapable,
				overrides: { command: 'ssh', prompt: longPrompt, sshRemoteId: 'remote-1' },
				expectedPrompt: longPrompt,
			},
		])('$label', ({ caps, overrides, expectedPrompt }) => {
			vi.mocked(getAgentCapabilities).mockReturnValueOnce(caps);
			expect(spawnWith(overrides).spawnArgs).toEqual(['--print', '--', expectedPrompt]);
			expect(mockChildProcess.stdin.write).not.toHaveBeenCalled();
		});

		it('sends every Claude Code prompt over stdin, however short', () => {
			vi.mocked(getAgentCapabilities).mockReturnValueOnce(stdinCapable);
			expect(spawnWith({ prompt: 'short' }).spawnArgs).toEqual(['--print']);
			expect(mockChildProcess.stdin.write).toHaveBeenCalledWith('short', expect.any(Function));
		});

		it('leaves Windows to the callers, which already pick stdin there', () => {
			vi.mocked(isWindows).mockReturnValue(true);
			try {
				vi.mocked(getAgentCapabilities).mockReturnValueOnce(stdinCapable);
				spawnWith({ command: 'claude.exe', prompt: longPrompt });
				expect(mockChildProcess.stdin.write).not.toHaveBeenCalled();
			} finally {
				vi.mocked(isWindows).mockReturnValue(false);
			}
		});
	});

	describe('SSH remote context', () => {
		it('should store sshRemoteId on managed process', () => {
			const { proc } = spawnWith({
				sshRemoteId: 'my-remote-server',
				sshRemoteHost: 'dev.example.com',
				sshStdinScript: 'exec claude',
			});

			expect(proc?.sshRemoteId).toBe('my-remote-server');
			expect(proc?.sshRemoteHost).toBe('dev.example.com');
		});

		// Stop over SSH used to signal only the local ssh client, leaving the remote
		// agent running. The launch script records the remote pid so Stop can reach it.
		it('records the remote agent pid ahead of a stdin launch script', () => {
			const { proc } = spawnWith({
				command: '/usr/bin/ssh',
				args: SSH_STDIN_ARGS,
				sshStdinScript: 'cd /project\nexec claude --print\n',
			});

			const pidFile = proc?.sshRemotePidFile;
			expect(pidFile).toMatch(/^\/tmp\/maestro-agent-[0-9a-f-]+\.pid$/);
			const written = mockChildProcess.stdin.write.mock.calls[0][0] as string;
			expect(written).toContain(`printf '%s %s\\n' "$$"`);
			expect(written).toContain(pidFile);
			expect(written.endsWith('cd /project\nexec claude --print\n')).toBe(true);
		});

		it('records nothing when the args are not a stdin-script ssh invocation', () => {
			const { proc } = spawnWith({
				args: ['-o', 'BatchMode=yes', 'user@host', '/bin/bash'],
				sshStdinScript: 'exec claude',
			});

			expect(proc?.sshRemotePidFile).toBeUndefined();
			expect(mockChildProcess.stdin.write.mock.calls[0][0]).toBe('exec claude');
		});

		describe('remote prompt-file owner handoff', () => {
			const artifact: NonNullable<ProcessConfig['promptArtifact']> = {
				owner: 'remote',
				sshRemoteId: 'synthetic-grok-remote',
				path: '/tmp/maestro-prompt-private-10e1.json',
				content: 'private-body-10e1: 雪\nsecond line',
				encoding: 'utf8',
				mode: 0o600,
				flag: 'wx',
				cleanup: 'turn',
			};
			const config = createBaseConfig({
				toolType: 'grok',
				command: '/usr/bin/ssh',
				args: ['-o', 'BatchMode=yes', 'user@host', '/bin/bash', '--norc', '--noprofile', '-s'],
				sshRemoteId: artifact.sshRemoteId,
				sshStdinScript: 'private-script-10e1\nexec /remote/bin/grok\n',
				// Direct callers may bypass the SSH builder's display redaction.
				sshRemoteCommand: `grok --prompt-file ${artifact.path} ${artifact.content}`,
				promptArtifact: artifact,
			});

			it.each(['', artifact.content])(
				'binds one remote owner without local materialization (%j)',
				(content) => {
					const { processes, spawner } = createTestContext();
					const start = vi.spyOn(turnRunner, 'startTurn');
					try {
						const result = spawner.spawn({ ...config, promptArtifact: { ...artifact, content } });
						expect(result.success).toBe(true);
						expect(mockSpawn).toHaveBeenCalledTimes(1);
						expect(start).toHaveBeenCalledTimes(1);
						const spec = start.mock.calls[0][0];
						expect(spec).not.toHaveProperty('promptArtifact');
						expect(spec.args).toEqual(config.args);
						const proc = processes.get(config.sessionId)!;
						expect(processes.size).toBe(1);
						expect(proc.sshRemotePromptArtifactPath).toBe(artifact.path);
						expect(proc.sshRemotePidFile).toMatch(
							/^\/tmp\/maestro-prompt-owner-[0-9a-f-]{36}\.pid$/
						);
						const script = mockChildProcess.stdin.write.mock.calls[0][0] as string;
						expect(script).toBe(spec.stdin);
						expect(script).toContain(`readonly _maestro_prompt_path='${artifact.path}'`);
						expect(script).toContain(
							`readonly _maestro_prompt_pid_file='${proc.sshRemotePidFile}'`
						);
						expect(script.match(/readonly _maestro_prompt_pid_file=/g)).toHaveLength(1);
						expect(script).not.toContain('maestro-agent-');
						expect(script).toContain(config.sshStdinScript);
						expect(mockChildProcess.stdin.end).toHaveBeenCalledTimes(1);
						expect(proc.args).toEqual(config.args);
						expect(proc.sshRemoteCommand).toBeUndefined();
						expect(proc).not.toHaveProperty('promptArtifact');
						expect(proc).not.toHaveProperty('sshStdinScript');
						expect(proc.tempFiles).toBeUndefined();
						expect(saveImageToTempFile).not.toHaveBeenCalled();
						mockChildProcess.stderr.emit(
							'error',
							new Error(`${artifact.path} ${artifact.content}`)
						);
						expect(logger.error).toHaveBeenCalledWith(
							'[ProcessManager] stderr error',
							'ProcessManager',
							{ sessionId: config.sessionId, error: 'Prompt-file process stderr failed.' }
						);
						const diagnostic = JSON.stringify([
							result,
							proc.command,
							proc.args,
							proc.maestroEnvVars,
							proc.sshRemoteCommand,
							vi.mocked(logger.debug).mock.calls,
							vi.mocked(logger.info).mock.calls,
							vi.mocked(logger.warn).mock.calls,
							vi.mocked(logger.error).mock.calls,
						]);
						for (const privateText of [artifact.path, 'private-body-10e1', 'private-script-10e1']) {
							expect(diagnostic).not.toContain(privateText);
						}
					} finally {
						start.mockRestore();
					}
				}
			);

			it('uses the same private owner when SSH closes nonzero', async () => {
				const { processes, spawner } = createTestContext();
				spawner.spawn(config);
				const proc = processes.get(config.sessionId)!;
				childHandlers(mockChildProcess).get('close')?.(255, null);
				await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
				const cleanup = mockChildProcess.stdin.end.mock.calls[0][0] as string;
				expect(cleanup).toContain(`f='${proc.sshRemotePidFile}'; a='${artifact.path}'`);
				expect(cleanup).toContain('kill -TERM');
				expect(cleanup).not.toContain('private-body-10e1');
				expect(cleanup).not.toContain('private-script-10e1');
				expect(mockSpawn.mock.calls[1][1]).toContain('user@host');
				childHandlers(mockChildProcess).get('exit')?.(0);
			});

			it('refuses a remote artifact bound to another host without spawning or exposing it', () => {
				const { processes, spawner } = createTestContext();
				expect(spawner.spawn({ ...config, sshRemoteId: 'different-remote' })).toEqual({
					pid: -1,
					success: false,
					error: 'Prompt-file delivery does not match its host plan.',
				});
				expect(mockSpawn).not.toHaveBeenCalled();
				expect(processes.size).toBe(0);
			});

			it('preserves ordinary SSH command display and the legacy PID namespace', () => {
				const { processes, spawner } = createTestContext();
				spawner.spawn({
					...config,
					toolType: 'codex',
					promptArtifact: undefined,
					sshStdinScript: 'exec codex exec --json\n',
					sshRemoteCommand: 'codex exec --json',
				});
				const proc = processes.get(config.sessionId)!;
				expect(proc.sshRemoteCommand).toBe('codex exec --json');
				expect(proc.sshRemotePromptArtifactPath).toBeUndefined();
				expect(proc.sshRemotePidFile).toMatch(/^\/tmp\/maestro-agent-[0-9a-f-]{36}\.pid$/);
				expect(mockChildProcess.stdin.write.mock.calls[0][0]).not.toContain('_maestro_prompt_path');
			});
		});

		// 2026-10-15: the local ssh of a Codex turn exited non-zero while Codex
		// kept working on the remote for two more minutes. The turn settled, the
		// synopsis resumed the thread under it, and Codex refused ("already has an
		// active writer"). An unrequested SSH failure now stops the remote agent.
		describe('remote agent after the local ssh client fails', () => {
			const sshConfig = () =>
				createBaseConfig({
					command: '/usr/bin/ssh',
					args: SSH_STDIN_ARGS,
					sshStdinScript: 'exec codex exec --json\n',
				});

			function closeWith(code: number | null, signal: string | null = null) {
				childHandlers(mockChildProcess).get('close')?.(code, signal);
			}

			afterEach(() => {
				__resetPendingRemoteReapsForTest();
			});

			it('terminates the remote agent when ssh exits non-zero on its own', async () => {
				const { processes, spawner } = createTestContext();
				spawner.spawn(sshConfig());
				const pidFile = processes.get('test-session')!.sshRemotePidFile!;
				const sshChild = mockChildProcess;

				closeWith(255);

				await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
				const [command, args] = mockSpawn.mock.calls[1] as [string, string[]];
				expect(command).toBe('/usr/bin/ssh');
				expect(args).toContain('user@host');
				const script = mockChildProcess.stdin.end.mock.calls[0][0] as string;
				expect(script).toContain(pidFile);
				expect(script).toContain('TERM');
				expect(mockChildProcess).not.toBe(sshChild);
			});

			// 2026-11-13: pedtome's sshd refused every connection for minutes after a
			// tunnel drop, so the one terminate failed and the orphaned Claude turn
			// committed and deployed while the tab's next send was already going out.
			it("hands an orphan the host refused to stop to the tab's next launch", async () => {
				const { processes, spawner, emitter } = createTestContext();
				const onExit = vi.fn();
				emitter.on('exit', onExit);
				spawner.spawn(sshConfig());
				const orphanPidFile = processes.get('test-session')!.sshRemotePidFile!;

				closeWith(255);
				await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
				// The signal ssh was refused too.
				childHandlers(mockChildProcess).get('exit')?.(255, null);
				await vi.waitFor(() => expect(onExit).toHaveBeenCalled());

				spawner.spawn(sshConfig());
				const nextPidFile = processes.get('test-session')!.sshRemotePidFile!;
				const launch = mockChildProcess.stdin.write.mock.calls[0][0] as string;
				expect(nextPidFile).not.toBe(orphanPidFile);
				expect(launch).toContain('kill -TERM');
				expect(launch.indexOf(orphanPidFile)).toBeGreaterThanOrEqual(0);
				expect(launch.indexOf(orphanPidFile)).toBeLessThan(launch.indexOf(nextPidFile));
				expect(launch.endsWith('exec codex exec --json\n')).toBe(true);

				// Confirmed by a launch that ended cleanly: a third launch carries no reap.
				closeWith(0);
				await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(2));
				spawner.spawn(sshConfig());
				const third = mockChildProcess.stdin.write.mock.calls[0][0] as string;
				expect(third).not.toContain(orphanPidFile);
			});

			it.each([
				['leaves the remote alone after a clean exit', 0, false],
				['leaves the remote to the Stop path when the user interrupted', 130, true],
			])('%s', async (_label, exitCode, interrupted) => {
				const { processes, spawner, emitter } = createTestContext();
				const onExit = vi.fn();
				emitter.on('exit', onExit);
				spawner.spawn(sshConfig());
				if (interrupted) processes.get('test-session')!.interrupted = true;

				closeWith(exitCode);

				await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
				expect(mockSpawn).toHaveBeenCalledTimes(1);
			});
		});
	});

	describe('durable SSH turns (keepTurnsOnDisconnect)', () => {
		const SSH_ARGS = SSH_STDIN_ARGS;
		const SCRIPT = 'cd /project\nexec claude --print\n';
		const sshConfig = (keep?: boolean) =>
			createBaseConfig({
				command: '/usr/bin/ssh',
				args: SSH_ARGS,
				sshStdinScript: SCRIPT,
				...(keep === undefined ? {} : { sshKeepTurnsOnDisconnect: keep }),
			});
		const RS = '\x1e';
		/** Each attempt's stdout marker, which comes before the agent's first byte. */
		const OUT_START = DURABLE_STDOUT_START.toString('latin1');

		function closeWith(child: any, code: number | null, signal: string | null = null) {
			childHandlers(child).get('close')?.(code, signal);
		}

		function stagePendingOrphan(digit: string) {
			const id = `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
			const orphan = {
				sshCommand: '/usr/bin/ssh',
				sshArgs: SSH_ARGS,
				pidFile: `/tmp/maestro-agent-${id}.pid`,
				sessionId: 'test-session',
				turnDir: `/tmp/maestro-turn-${id}`,
			};
			reapRemoteAgent(orphan, [60_000]);
			childHandlers(mockSpawn.mock.results[0].value).get('exit')?.(255);
			mockSpawn.mockClear();
			return orphan;
		}

		afterEach(() => {
			__resetPendingRemoteReapsForTest();
		});

		// D1: with the switch off, the wire is exactly today's.
		it.each([undefined, false])("sends today's launch unchanged when the switch is %s", (keep) => {
			const { processes, spawner } = createTestContext();
			spawner.spawn(sshConfig(keep));
			const pidFile = processes.get('test-session')!.sshRemotePidFile!;
			const written = mockChildProcess.stdin.write.mock.calls[0][0] as string;
			expect(written).toBe(withRemotePidRecord(SCRIPT, pidFile));
			expect(written).not.toContain('maestro-turn-');
		});

		it("wraps today's launch, unchanged, in the durable envelope when the switch is on", () => {
			const { processes, spawner } = createTestContext();
			spawner.spawn(sshConfig(true));
			const pidFile = processes.get('test-session')!.sshRemotePidFile!;
			const written = mockChildProcess.stdin.write.mock.calls[0][0] as string;
			expect(written).toMatch(/^\{\n/);
			expect(written).toMatch(/d='\/tmp\/maestro-turn-[0-9a-f-]{36}'/);
			expect(written.endsWith(`\n}\n${withRemotePidRecord(SCRIPT, pidFile)}`)).toBe(true);
		});

		it('leaves Codex on the plain launch while its host supervision would misread a reconnect', () => {
			const { spawner } = createTestContext();
			spawner.spawn({ ...sshConfig(true), toolType: 'codex', command: '/usr/bin/ssh' });
			expect(mockChildProcess.stdin.write.mock.calls[0][0]).not.toContain('maestro-turn-');
		});

		// D4: a lost link does not settle the turn; the entry stays, so the tab
		// stays busy and the queue waits. The reattach resumes from the offsets
		// received, and the turn settles with the agent's own code.
		it('keeps the turn through a lost link, reattaches from the offsets, and settles with the agent', async () => {
			const { processes, spawner, emitter } = createTestContext();
			const onExit = vi.fn();
			const onData = vi.fn();
			emitter.on('exit', onExit);
			spawner.spawn(sshConfig(true));
			const managed = processes.get('test-session')!;
			const launch = mockChildProcess;
			launch.stderr.emit('data', Buffer.from(`${RS}S\n`));
			launch.stdout.emit('data', Buffer.from(OUT_START + 'first line\nsecond li'));
			closeWith(launch, 255);

			await new Promise((r) => setTimeout(r, 300));
			expect(onExit).not.toHaveBeenCalled();
			expect(processes.get('test-session')).toBe(managed);
			expect(reapSpawns()).toHaveLength(0);

			await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2), { timeout: 5000 });
			const reattach = mockChildProcess;
			expect(managed.childProcess).toBe(reattach);
			const script = reattach.stdin.end.mock.calls[0]?.[0] ?? reattach.stdin.write.mock.calls[0][0];
			expect(script).toContain(`o=${'first line\nsecond li'.length}; e=0`);
			emitter.on('raw-stdout', onData);
			reattach.stdout.emit('data', Buffer.from(OUT_START + 'ne\n'));
			reattach.stderr.emit('data', Buffer.from(`${RS}S\n${RS}E0\n`));
			closeWith(reattach, 0);

			await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
			expect(onExit.mock.calls[0].slice(0, 2)).toEqual(['test-session', 0]);
			expect(onData).toHaveBeenCalledWith('test-session', 'ne\n');
			// The settled turn's dir is removed on the host.
			await vi.waitFor(() => expect(reapSpawns()).toHaveLength(1));
			expect(reapSpawns()[0]).toMatch(/^d='\/tmp\/maestro-turn-[0-9a-f-]{36}'/);
			expect(reapSpawns()[0]).toContain('rm -rf -- "$d"');
		}, 10_000);

		// D5: Stop while reconnecting settles the turn as stopped and hands the
		// agent to the reap, which retries until the host answers.
		it('a Stop while reconnecting settles the turn and reaps the agent with its dir', async () => {
			const { processes, spawner, emitter } = createTestContext();
			const onExit = vi.fn();
			emitter.on('exit', onExit);
			spawner.spawn(sshConfig(true));
			const managed = processes.get('test-session')!;
			mockChildProcess.stderr.emit('data', Buffer.from(`${RS}S\n`));
			closeWith(mockChildProcess, 255);
			await new Promise((r) => setTimeout(r, 100));
			managed.interrupted = true;

			await vi.waitFor(() => expect(onExit).toHaveBeenCalled(), { timeout: 2000 });
			expect(mockSpawn).toHaveBeenCalledTimes(1);
			await vi.waitFor(() => expect(reapSpawns()).toHaveLength(1), { timeout: 5000 });
			expect(reapSpawns()[0]).toContain('kill -TERM');
			expect(reapSpawns()[0]).toContain(managed.sshRemotePidFile!);
		}, 10_000);

		it("registers a stopped turn's reap before the tab is released, so a send inside the grace runs it first", async () => {
			const { processes, spawner, emitter } = createTestContext();
			const onExit = vi.fn();
			emitter.on('exit', onExit);
			spawner.spawn(sshConfig(true));
			const managed = processes.get('test-session')!;
			mockChildProcess.stderr.emit('data', Buffer.from(`${RS}S\n`));
			managed.interrupted = true;
			closeWith(mockChildProcess, null, 'SIGINT');
			await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
			// Still inside the Stop's grace: nothing sent to the host yet, but the
			// next launch on this tab takes the reap and runs it before its agent.
			expect(reapSpawns()).toHaveLength(0);
			expect(takePendingRemoteReaps('test-session', '/usr/bin/ssh', SSH_ARGS)).toEqual([
				expect.objectContaining({
					pidFile: managed.sshRemotePidFile,
					turnDir: expect.stringMatching(/^\/tmp\/maestro-turn-/),
				}),
			]);
		});

		it("runs an earlier turn's reap before staging, and keeps it pending when the launch never ran", async () => {
			const { processes, spawner, emitter } = createTestContext();
			const onExit = vi.fn();
			emitter.on('exit', onExit);
			const orphan = stagePendingOrphan('2');
			spawner.spawn(sshConfig(true));
			const written = mockChildProcess.stdin.write.mock.calls[0][0] as string;
			// The reap comes first, outside the envelope: a staging failure cannot skip it.
			expect(written.indexOf(orphan.pidFile)).toBeGreaterThanOrEqual(0);
			expect(written.indexOf(orphan.pidFile)).toBeLessThan(written.indexOf('\n{\n'));
			// Still visible to a successor launch until this one confirms it ran.
			expect(takePendingRemoteReaps('test-session', '/usr/bin/ssh', SSH_ARGS)).toEqual([
				expect.objectContaining({ pidFile: orphan.pidFile }),
			]);
			// The host never ran the launch (no started marker): the reap goes back.
			closeWith(mockChildProcess, 255);
			await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
			expect(processes.has('test-session')).toBe(false);
			await vi.waitFor(() =>
				expect(reapSpawns().some((script) => script.includes(orphan.pidFile))).toBe(true)
			);
		});

		it('hands the carried reaps back when the host refused to start a second agent beside an earlier one', async () => {
			const { spawner, emitter } = createTestContext();
			const onExit = vi.fn();
			emitter.on('exit', onExit);
			const orphan = stagePendingOrphan('3');
			// Switch off: today's launch, which still carries the earlier durable turn's reap.
			spawner.spawn(sshConfig(false));
			const written = mockChildProcess.stdin.write.mock.calls[0][0] as string;
			expect(written).toContain(`exit ${PRE_LAUNCH_REAP_REFUSED_EXIT_CODE}`);
			expect(written.indexOf(orphan.turnDir)).toBeLessThan(written.indexOf('exec claude'));
			expect(takePendingRemoteReaps('test-session', '/usr/bin/ssh', SSH_ARGS)).toEqual([
				expect.objectContaining({ pidFile: orphan.pidFile }),
			]);
			closeWith(mockChildProcess, PRE_LAUNCH_REAP_REFUSED_EXIT_CODE);
			await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
			await vi.waitFor(() =>
				expect(reapSpawns().some((script) => script.includes(orphan.turnDir))).toBe(true)
			);
		});

		it.each([
			['its ssh never reached the host', 255, null],
			['it was stopped before its script ran', null, 'SIGINT'],
		] as const)(
			"hands the carried reaps back when a plain launch's %s",
			async (_why, code, signal) => {
				const { spawner, emitter } = createTestContext();
				const onExit = vi.fn();
				emitter.on('exit', onExit);
				const orphan = stagePendingOrphan('4');
				spawner.spawn(sshConfig(false));
				expect(takePendingRemoteReaps('test-session', '/usr/bin/ssh', SSH_ARGS)).toEqual([
					expect.objectContaining({ pidFile: orphan.pidFile }),
				]);
				closeWith(mockChildProcess, code, signal);
				await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
				await vi.waitFor(() =>
					expect(reapSpawns().some((script) => script.includes(orphan.turnDir))).toBe(true)
				);
			}
		);

		it('a successor launched before a stopped launch settles still carries the earlier reap', () => {
			const { processes, spawner } = createTestContext();
			const orphan = stagePendingOrphan('5');
			spawner.spawn(sshConfig(false));
			const first = mockChildProcess.stdin.write.mock.calls[0][0] as string;
			expect(first).toContain(orphan.turnDir);
			// Stopped and released before its ssh closed: the next send starts now.
			processes.delete('test-session');
			spawner.spawn(sshConfig(false));
			const second = mockChildProcess.stdin.write.mock.calls[0][0] as string;
			expect(second).toContain(orphan.turnDir);
			expect(second.indexOf(orphan.turnDir)).toBeLessThan(second.indexOf('exec claude'));
		});

		it('a closed durable turn forgets its record and registers its reap at once', () => {
			const { processes, spawner } = createTestContext();
			spawner.spawn(sshConfig(true));
			const managed = processes.get('test-session')!;
			mockChildProcess.stderr.emit('data', Buffer.from(`${RS}S\n`));
			expect(durableRecords.has('test-session')).toBe(true);
			managed.reapDurableTurn!();
			// A quit right behind the close finds nothing to restore.
			expect(durableRecords.has('test-session')).toBe(false);
			expect(reapSpawns()).toHaveLength(1);
			expect(reapSpawns()[0]).toContain(managed.sshRemotePidFile!);
			durableRecords.clear();
		});

		// Stage 4: the app quits mid-turn and the next launch picks the turn up.
		describe('across an app restart', () => {
			afterEach(() => durableRecords.clear());

			it('records the turn at its start and forgets it once it settles', async () => {
				const { processes, spawner, emitter } = createTestContext();
				const onExit = vi.fn();
				emitter.on('exit', onExit);
				spawner.spawn(sshConfig(true));
				const managed = processes.get('test-session')!;
				const record = durableRecords.get('test-session');
				expect(record).toMatchObject({
					sshCommand: '/usr/bin/ssh',
					pidFile: managed.sshRemotePidFile,
					outOffset: 0,
					errOffset: 0,
				});
				expect(record.dir).toMatch(/^\/tmp\/maestro-turn-/);
				mockChildProcess.stderr.emit('data', Buffer.from(`${RS}S\n${RS}E0\n`));
				closeWith(mockChildProcess, 0);
				await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
				expect(durableRecords.size).toBe(0);
			});

			it('rewrites the record with the offsets while the turn runs, so a crash resumes near the tab', () => {
				const { spawner } = createTestContext();
				spawner.spawn(sshConfig(true));
				const [turn, from, write, isDetached] = vi
					.mocked(keepDurableOffsetsCurrent)
					.mock.calls.at(-1)!;
				expect(from).toEqual({ outOffset: 0, errOffset: 0 });
				expect(isDetached()).toBe(false);
				mockChildProcess.stderr.emit('data', Buffer.from(`${RS}S\n${RS}D3\nabc\x1f`));
				mockChildProcess.stdout.emit('data', Buffer.from(OUT_START + 'line one\nline tw'));
				write(turn.restartOffsets());
				expect(durableRecords.get('test-session')).toMatchObject({
					outOffset: 'line one\n'.length,
					errOffset: 3,
				});
			});

			it('a quit detaches the turn: recorded at the last line end, not settled, not stopped on the host', async () => {
				const { processes, spawner, emitter } = createTestContext();
				const onExit = vi.fn();
				emitter.on('exit', onExit);
				const accountDir = '~/copilot-work';
				spawner.spawn({ ...sshConfig(true), accountDir });
				const managed = processes.get('test-session')!;
				mockChildProcess.stderr.emit('data', Buffer.from(`${RS}S\n${RS}D3\nabc\x1f`));
				mockChildProcess.stdout.emit('data', Buffer.from(OUT_START + 'line one\nline tw'));
				managed.detachDurableTurn!();
				processes.delete('test-session');
				closeWith(mockChildProcess, null, 'SIGTERM');
				await new Promise((r) => setTimeout(r, 300));
				expect(durableRecords.get('test-session')).toMatchObject({
					outOffset: 'line one\n'.length,
					errOffset: 3,
					accountDir,
				});
				expect(onExit).not.toHaveBeenCalled();
				expect(mockSpawn).toHaveBeenCalledTimes(1);
				expect(reapSpawns()).toHaveLength(0);
			});

			it('the next launch shows the turn busy at once, reattaches from its offsets, and settles with the agent', async () => {
				const { processes, spawner, emitter } = createTestContext();
				const accountDir = '~/copilot-work';
				const record = makeDurableRecord({
					outOffset: 120,
					errOffset: 4,
					tabId: 'tab-1',
					accountDir,
				});
				const { dir, pidFile } = record;
				durableRecords.set('agent-1-ai-tab-1', record);
				const onExit = vi.fn();
				const onData = vi.fn();
				emitter.on('exit', onExit);
				emitter.on('raw-stdout', onData);

				expect(spawner.restoreRecordedDurableTurns()).toBe(1);
				// Busy (and refusing a second writer) before anything reaches the host.
				const managed = processes.get('agent-1-ai-tab-1')!;
				expect(managed).toMatchObject({ sshRemotePidFile: pidFile, tabId: 'tab-1', accountDir });
				expect(mockSpawn).not.toHaveBeenCalled();

				const handled = vi.spyOn(StdoutHandler.prototype, 'handleData');
				spawner.startRestoredDurableTurns();
				spawner.startRestoredDurableTurns();
				expect(mockSpawn).toHaveBeenCalledTimes(1);
				const script =
					mockChildProcess.stdin.end.mock.calls[0]?.[0] ??
					mockChildProcess.stdin.write.mock.calls[0][0];
				expect(script).toContain(`d='${dir}'`);
				// stdout from its first byte (the replay), stderr from its offset.
				expect(script).toContain('o=0; e=4');
				expect(managed.childProcess).toBe(mockChildProcess);

				// The 120 bytes the tab already has rebuild the parser's state in a
				// handler that emits nothing; only the rest reaches the tab.
				const before = 'x'.repeat(119) + '\n';
				mockChildProcess.stdout.emit('data', Buffer.from(OUT_START + before + 'rest\n'));
				mockChildProcess.stderr.emit('data', Buffer.from(`${RS}S\n${RS}E0\n`));
				closeWith(mockChildProcess, 0);
				await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
				expect(onExit.mock.calls[0].slice(0, 2)).toEqual(['agent-1-ai-tab-1', 0]);
				expect(onData.mock.calls).toEqual([['agent-1-ai-tab-1', 'rest\n']]);
				const calls = handled.mock.calls.map((call, i) => ({
					text: call[1],
					handler: handled.mock.contexts[i],
				}));
				expect(calls.map((c) => c.text)).toEqual([before, 'rest\n']);
				// Two handlers: the silent replay one, then the live one.
				expect(calls[0].handler).not.toBe(calls[1].handler);
				handled.mockRestore();
				expect(durableRecords.size).toBe(0);
				await vi.waitFor(() => expect(reapSpawns()).toHaveLength(1));
				expect(reapSpawns()[0]).toContain(`d='${dir}'`);
				expect(reapSpawns()[0]).toContain('rm -rf -- "$d"');
			});

			const restoredRecord = (dir = '/tmp/maestro-turn-0b5c6a52-4bb4-4f6f-8f0e-1f2a3b4c5d6e') =>
				makeDurableRecord({ dir });

			it('a restored turn closed before a renderer asked is forgotten and reaped at once, never reattached', async () => {
				const { processes, spawner } = createTestContext();
				durableRecords.set('agent-1-ai-tab-1', restoredRecord());
				spawner.restoreRecordedDurableTurns();
				processes.get('agent-1-ai-tab-1')!.stopPendingDurableTurn!('kill');
				processes.delete('agent-1-ai-tab-1');
				// Gone from the record now: a quit right after cannot bring it back.
				expect(durableRecords.size).toBe(0);
				await vi.waitFor(() => expect(reapSpawns()).toHaveLength(1));
				expect(reapSpawns()[0]).toContain('kill -TERM');
				spawner.startRestoredDurableTurns();
				expect(mockSpawn).toHaveBeenCalledTimes(1);
			});

			it('a quit before a restored turn reattaches keeps its record and leaves its remote turn alone', () => {
				const { processes, spawner } = createTestContext();
				durableRecords.set('agent-1-ai-tab-1', restoredRecord());
				spawner.restoreRecordedDurableTurns();
				processes.get('agent-1-ai-tab-1')!.stopPendingDurableTurn!('shutdown');
				processes.delete('agent-1-ai-tab-1');
				// A late renderer query after the quit starts nothing.
				spawner.startRestoredDurableTurns();
				expect(mockSpawn).not.toHaveBeenCalled();
				expect(durableRecords.get('agent-1-ai-tab-1')).toMatchObject({ outOffset: 0 });
				expect(
					takePendingRemoteReaps('agent-1-ai-tab-1', '/usr/bin/ssh', restoredRecord().sshArgs)
				).toEqual([]);
			});

			it('a Stop before a restored turn reattaches stops the agent, settles the turn, and never attaches', async () => {
				const { processes, spawner, emitter } = createTestContext();
				const onExit = vi.fn();
				emitter.on('exit', onExit);
				durableRecords.set('agent-1-ai-tab-1', restoredRecord());
				spawner.restoreRecordedDurableTurns();
				const managed = processes.get('agent-1-ai-tab-1')!;
				managed.interrupted = true;
				managed.stopPendingDurableTurn!('interrupt');
				await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
				expect(processes.has('agent-1-ai-tab-1')).toBe(false);
				expect(durableRecords.size).toBe(0);
				// SIGINT now, as a Stop asks; the reap (registered already) after the grace.
				const interrupt = mockSpawn.mock.results
					.map((r) => r.value.stdin.end.mock.calls[0]?.[0] as string | undefined)
					.find((script) => script?.includes('kill -INT'));
				expect(interrupt).toContain('/tmp/maestro-agent-0b5c6a52');
				expect(interrupt).toContain(restoredRecord().dir);
				expect(
					takePendingRemoteReaps('agent-1-ai-tab-1', '/usr/bin/ssh', restoredRecord().sshArgs)
				).toEqual([expect.objectContaining({ turnDir: restoredRecord().dir })]);
				const spawnsBefore = mockSpawn.mock.calls.length;
				spawner.startRestoredDurableTurns();
				// No attach after the Stop: not even an ssh process.
				expect(mockSpawn.mock.calls.length).toBe(spawnsBefore);
				expect(reapSpawns()).toHaveLength(0);
			});
		});

		/** The terminate scripts sent to the host (detached signal ssh processes). */
		function reapSpawns(): string[] {
			return mockSpawn.mock.results
				.map((r) => r.value)
				.filter((child) => child.stdin.end.mock.calls.length > 0)
				.map((child) => child.stdin.end.mock.calls[0][0])
				.filter((script): script is string => typeof script === 'string')
				.filter((script) => script.includes('maestro-turn-') && script.includes('rm -rf'));
		}
	});

	describe('local prompt-file sink', () => {
		const artifact: NonNullable<ProcessConfig['promptArtifact']> = {
			owner: 'local',
			path: nodePath.join(nodeOs.tmpdir(), 'maestro-prompt-synthetic-10et.json'),
			content: JSON.stringify([{ type: 'text', text: '雪\nprivate-turn-10et' }]),
			encoding: 'utf8',
			mode: 0o600,
			flag: 'wx',
			cleanup: 'turn',
		};
		const config = createBaseConfig({
			toolType: 'grok',
			command: nodePath.join(nodeOs.tmpdir(), 'synthetic-grok.exe'),
			args: ['--output-format', 'streaming-json', '--prompt-file', artifact.path],
			promptArtifact: artifact,
		});

		beforeEach(() => {
			// The production Grok file route remains inactive; opt in only this fixture.
			const definition = getAgentDefinition('grok')!;
			vi.spyOn(agentDefinitions, 'getAgentDefinition').mockReturnValue({
				...definition,
				promptFileArgs: (file) => ['--prompt-file', file],
			});
			vi.spyOn(nodeFs, 'openSync').mockReturnValue(41);
			vi.spyOn(nodeFs, 'writeFileSync').mockImplementation(() => {});
			vi.spyOn(nodeFs, 'fstatSync').mockReturnValue({ dev: 1, ino: 41 } as nodeFs.Stats);
			vi.spyOn(nodeFs, 'lstatSync').mockReturnValue({ dev: 1, ino: 41 } as nodeFs.Stats);
			vi.spyOn(nodeFs, 'unlinkSync').mockImplementation(() => {});
			vi.spyOn(nodeFs, 'closeSync').mockImplementation(() => {});
			vi.spyOn(sentry, 'captureException').mockResolvedValue();
		});
		afterEach(() => {
			vi.restoreAllMocks();
			vi.mocked(isWindows).mockReturnValue(false);
		});

		it.each([
			{ name: 'empty', windows: false, content: '' },
			{ name: 'Unicode', windows: false, content: artifact.content },
			{
				name: 'large Windows input',
				windows: true,
				content: JSON.stringify([{ type: 'text', text: '雪\n'.repeat(50000) }]),
			},
		])(
			'delivers $name exactly once despite competing legacy options',
			async ({ windows, content }) => {
				vi.mocked(isWindows).mockReturnValue(windows);
				const { spawner, processes } = createTestContext();
				const imageArgs = vi.fn(() => ['--legacy-image']);
				const imagePromptBuilder = vi.fn(() => 'legacy-image-prefix');
				const promptArgs = vi.fn(() => ['--single']);
				expect(
					spawner.spawn({
						...config,
						promptArtifact: { ...artifact, content },
						prompt: 'obsolete raw prompt',
						images: ['data:image/png;base64,c3ludGhldGlj'],
						imageArgs,
						imagePromptBuilder,
						promptArgs,
						sendPromptViaStdin: true,
						sendPromptViaStdinRaw: true,
					})
				).toMatchObject({ success: true });
				expect(nodeFs.openSync).toHaveBeenCalledExactlyOnceWith(artifact.path, 'wx', 0o600);
				expect(nodeFs.writeFileSync).toHaveBeenCalledExactlyOnceWith(41, content, 'utf8');
				expect(mockSpawn).toHaveBeenCalledExactlyOnceWith(
					config.command,
					config.args,
					expect.objectContaining({ shell: false })
				);
				for (const legacy of [
					saveImageToTempFile,
					buildStreamJsonMessage,
					imageArgs,
					imagePromptBuilder,
					promptArgs,
				]) {
					expect(legacy).not.toHaveBeenCalled();
				}
				expect(mockChildProcess.stdin.write).not.toHaveBeenCalled();
				expect(mockChildProcess.stdin.end).toHaveBeenCalledTimes(1);
				expect(processes.get(config.sessionId)).toMatchObject({ isBatchMode: true, args: [] });
				expect(processes.get(config.sessionId)?.tempFiles).toBeUndefined();
				expect(nodeFs.unlinkSync).not.toHaveBeenCalled();
				childHandlers(mockChildProcess).get('close')?.(0, null);
				await vi.waitFor(() => expect(processes.size).toBe(0));
				expect(nodeFs.unlinkSync).toHaveBeenCalledExactlyOnceWith(artifact.path);
				expect(nodeFs.closeSync).toHaveBeenCalledExactlyOnceWith(41);
			}
		);

		it('cleans an owned artifact on synchronous spawn failure using a fixed private diagnostic', () => {
			const { spawner, processes } = createTestContext();
			mockSpawn.mockImplementationOnce(() => {
				throw new Error(`${artifact.path}: ${artifact.content}`);
			});
			expect(spawner.spawn(config)).toEqual({
				pid: -1,
				success: false,
				error: 'Prompt-file process could not be started.',
			});
			expect(nodeFs.unlinkSync).toHaveBeenCalledExactlyOnceWith(artifact.path);
			expect(nodeFs.closeSync).toHaveBeenCalledExactlyOnceWith(41);
			expect(processes.size).toBe(0);
			expect(sentry.captureException).toHaveBeenCalledExactlyOnceWith(
				new Error('Prompt-file process could not be started.')
			);
			expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain(artifact.path);
			expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('private-turn-10et');
		});

		it.each(['error', 'cancelled'] as const)(
			'cleans a started reader after %s and reports one outcome',
			async (outcome) => {
				const { spawner, processes, emitter } = createTestContext();
				const exit = vi.fn();
				const data = vi.fn();
				const agentError = vi.fn();
				emitter.on('exit', exit);
				emitter.on('data', data);
				emitter.on('agent-error', agentError);
				spawner.spawn(config);
				const handlers = childHandlers(mockChildProcess);
				if (outcome === 'error') {
					// An asynchronous spawn failure never acquired a native process.
					mockChildProcess.pid = undefined;
					handlers.get('error')?.(new Error(`${artifact.path}: ${artifact.content}`));
				} else processes.get(config.sessionId)!.interrupted = true;
				handlers.get('close')?.(
					outcome === 'error' ? -1 : 130,
					outcome === 'cancelled' ? 'SIGINT' : null
				);
				await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(1));
				expect(processes.size).toBe(0);
				expect(nodeFs.unlinkSync).toHaveBeenCalledExactlyOnceWith(artifact.path);
				expect(nodeFs.closeSync).toHaveBeenCalledExactlyOnceWith(41);
				const diagnostics = JSON.stringify([
					exit.mock.calls,
					data.mock.calls,
					agentError.mock.calls,
					vi.mocked(logger.error).mock.calls,
				]);
				expect(diagnostics).not.toContain(artifact.path);
				expect(diagnostics).not.toContain('private-turn-10et');
			}
		);

		it('cleans a superseded reader without touching the successor file or exit', async () => {
			const { spawner, processes, emitter } = createTestContext();
			const exit = vi.fn();
			emitter.on('exit', exit);
			spawner.spawn(config);
			const oldChild = mockChildProcess;
			const nextPath = nodePath.join(nodeOs.tmpdir(), 'maestro-prompt-successor-10et.json');
			vi.mocked(nodeFs.openSync).mockReturnValueOnce(42);
			spawner.spawn({
				...config,
				args: [...config.args.slice(0, -1), nextPath],
				promptArtifact: { ...artifact, path: nextPath },
			});
			const successor = processes.get(config.sessionId);
			childHandlers(oldChild).get('close')?.(143, 'SIGTERM');
			await vi.waitFor(() => expect(nodeFs.closeSync).toHaveBeenCalledExactlyOnceWith(41));
			expect(nodeFs.unlinkSync).toHaveBeenCalledExactlyOnceWith(artifact.path);
			expect(processes.get(config.sessionId)).toBe(successor);
			expect(exit).not.toHaveBeenCalled();
			childHandlers(mockChildProcess).get('close')?.(0, null);
			await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(1));
			expect(nodeFs.unlinkSync).toHaveBeenNthCalledWith(2, nextPath);
			expect(nodeFs.closeSync).toHaveBeenNthCalledWith(2, 42);
		});

		it.each([
			{ sshRemoteId: 'remote-10et' },
			{ sshStdinScript: 'exec remote-grok' },
			{ args: [...config.args, '--single', 'second-source'] },
		])('refuses local artifacts crossing host/argv boundaries (%j)', (overrides) => {
			const { spawner, processes } = createTestContext();
			expect(spawner.spawn({ ...config, ...overrides })).toEqual({
				pid: -1,
				success: false,
				error: 'Prompt-file delivery does not match its host plan.',
			});
			expect(mockSpawn).not.toHaveBeenCalled();
			expect(nodeFs.openSync).not.toHaveBeenCalled();
			expect(processes.size).toBe(0);
		});
	});

	describe('image input-format flag (regression: commit 2d227ed0)', () => {
		it.each([
			['when images are present with default Claude Code args', {}],
			['even when sendPromptViaStdin is true', { sendPromptViaStdin: true }],
		])('should add --input-format stream-json %s', (_label, extra) => {
			const { spawnArgs } = spawnWith({
				args: CLAUDE_DEFAULT_ARGS,
				images: ['data:image/png;base64,abc123'],
				prompt: 'describe this image',
				...extra,
			});

			expect(spawnArgs).toContain('--input-format');
			expect(spawnArgs[spawnArgs.indexOf('--input-format') + 1]).toBe('stream-json');
		});

		it('should not duplicate --input-format when it is already in args', () => {
			const { spawnArgs } = spawnWith({
				args: [...CLAUDE_DEFAULT_ARGS, '--input-format', 'stream-json'],
				images: ['data:image/png;base64,abc123'],
				prompt: 'describe this image',
			});

			expect(spawnArgs.filter((arg) => arg === '--input-format')).toHaveLength(1);
		});

		it.each([
			['when images are present', ['data:image/png;base64,abc123'], 'describe this image'],
			[
				'with multiple images',
				[
					'data:image/png;base64,abc123',
					'data:image/jpeg;base64,def456',
					'data:image/webp;base64,ghi789',
				],
				'compare these images',
			],
		])('should send stream-json message via stdin %s', (_label, images, prompt) => {
			const { spawnArgs } = spawnWith({ args: CLAUDE_DEFAULT_ARGS, images, prompt });

			expect(spawnArgs).toContain('--input-format');
			expect(buildStreamJsonMessage).toHaveBeenCalledWith(prompt, images);
			expect(mockChildProcess.stdin.write).toHaveBeenCalled();
			expect(mockChildProcess.stdin.end).toHaveBeenCalled();
		});
	});

	describe('promptViaStdin detection', () => {
		it.each<{
			label: string;
			overrides: Partial<ProcessConfig>;
			expectPromptInArgs: boolean;
		}>([
			{
				label: 'should NOT treat --output-format stream-json as promptViaStdin',
				overrides: { args: CLAUDE_DEFAULT_ARGS, prompt: 'hello' },
				expectPromptInArgs: true,
			},
			{
				label: 'should treat --input-format stream-json as promptViaStdin',
				overrides: {
					args: [...CLAUDE_DEFAULT_ARGS, '--input-format', 'stream-json'],
					prompt: 'hello',
				},
				expectPromptInArgs: false,
			},
			{
				label: 'should treat sendPromptViaStdin as promptViaStdin',
				overrides: { args: CLAUDE_DEFAULT_ARGS, prompt: 'hello', sendPromptViaStdin: true },
				expectPromptInArgs: false,
			},
			{
				label: 'should treat sendPromptViaStdinRaw as promptViaStdin',
				overrides: { args: CLAUDE_DEFAULT_ARGS, prompt: 'hello', sendPromptViaStdinRaw: true },
				expectPromptInArgs: false,
			},
		])('$label', ({ overrides, expectPromptInArgs }) => {
			const { spawnArgs } = spawnWith(overrides);
			if (expectPromptInArgs) {
				expect(spawnArgs).toContain('--');
				expect(spawnArgs).toContain('hello');
			} else {
				expect(spawnArgs).not.toContain('--');
				expect(spawnArgs).not.toContain('hello');
			}
		});
	});

	describe('stdin write guard for non-stream-json-input agents', () => {
		it('should NOT write stream-json to stdin when prompt is already in CLI args (Codex --json)', () => {
			vi.mocked(getAgentCapabilities).mockReturnValueOnce({
				supportsStreamJsonInput: false,
			} as any);

			const { spawnArgs } = spawnWith({
				toolType: 'codex',
				command: 'codex',
				args: ['exec', '--json', '--dangerously-bypass-approvals-and-sandbox'],
				prompt: 'test prompt',
			});

			expect(spawnArgs).toContain('--');
			expect(spawnArgs).toContain('test prompt');
			expect(buildStreamJsonMessage).not.toHaveBeenCalled();
			expect(mockChildProcess.stdin.end).toHaveBeenCalled();
		});
	});

	describe('child process event handling', () => {
		it.each([
			['should listen on "close" event (not "exit") to ensure all stdio data is drained', 'close'],
			['should listen for "error" events on the child process', 'error'],
		])('%s', (_label, eventName) => {
			spawnWith({ prompt: 'test' });
			const eventNames = (mockChildProcess.on.mock.calls as [string, Function][]).map(
				([event]) => event
			);
			expect(eventNames).toContain(eventName);
		});

		it('does not settle the turn on "exit" alone (that listener only arms the stdio watchdog)', async () => {
			const { spawner, emitter, processes } = createTestContext();
			const config = createBaseConfig({ prompt: 'test' });
			const onExit = vi.fn();
			emitter.on('exit', onExit);

			spawner.spawn(config);
			const exitHandlers = (mockChildProcess.on.mock.calls as [string, Function][])
				.filter(([event]) => event === 'exit')
				.map(([, fn]) => fn);
			exitHandlers.forEach((fn) => fn(0, null));
			await new Promise((resolve) => setTimeout(resolve, 10));

			expect(onExit).not.toHaveBeenCalled();
			expect(processes.has(config.sessionId)).toBe(true);
		});

		it('releases the entry and reports exit when handleExit throws before doing so', async () => {
			const { spawner, emitter, processes } = createTestContext();
			const config = createBaseConfig({ prompt: 'test' });
			const onExit = vi.fn();
			emitter.on('exit', onExit);

			spawner.spawn(config);
			const exitHandler = (spawner as any).exitHandler;
			vi.spyOn(exitHandler, 'handleExit').mockRejectedValueOnce(new Error('boom'));
			const handlers = childHandlers(mockChildProcess);

			handlers.get('close')?.(130);
			await vi.waitFor(() => expect(onExit).toHaveBeenCalledWith(config.sessionId, 130));
			expect(processes.has(config.sessionId)).toBe(false);
		});
	});

	// Regression (issue #1044): ProcessManager.spawn() kills the process holding a
	// sessionId before registering the replacement under the same key. The killed
	// process drains stdio and fires `close` afterwards, and every downstream
	// handler is keyed by sessionId alone - so those late events used to be
	// attributed to the live successor, surfacing "Agent exited with code 143"
	// (SIGTERM) on a healthy turn and deleting the successor's tracking entry.
	describe('late events from a superseded generation', () => {
		function spawnTwoGenerations() {
			const ctx = createTestContext();
			const config = createBaseConfig({ prompt: 'first turn' });

			ctx.spawner.spawn(config);
			const first = mockChildProcess;
			const firstHandlers = childHandlers(first);

			// ProcessManager.spawn() kills the predecessor (dropping its map entry)
			// before the spawner registers the successor under the same key.
			ctx.processes.delete(config.sessionId);
			ctx.spawner.spawn(createBaseConfig({ prompt: 'second turn' }));
			const second = ctx.processes.get(config.sessionId);

			return { ...ctx, config, first, firstHandlers, second };
		}

		it('ignores a late close from the killed predecessor', async () => {
			const { emitter, processes, config, firstHandlers, second } = spawnTwoGenerations();
			const onExit = vi.fn();
			const onAgentError = vi.fn();
			emitter.on('exit', onExit);
			emitter.on('agent-error', onAgentError);

			// Predecessor finally reports its SIGTERM death (128 + 15).
			firstHandlers.get('close')?.(143);
			// handleExit is async - give the (suppressed) exit path room to run.
			await new Promise((resolve) => setTimeout(resolve, 10));

			expect(onExit).not.toHaveBeenCalled();
			expect(onAgentError).not.toHaveBeenCalled();
			// The live process stays tracked, so the user can still stop it.
			expect(processes.get(config.sessionId)).toBe(second);
		});

		it('ignores a late error from the killed predecessor', () => {
			const { emitter, processes, config, firstHandlers, second } = spawnTwoGenerations();
			const onExit = vi.fn();
			const onAgentError = vi.fn();
			emitter.on('exit', onExit);
			emitter.on('agent-error', onAgentError);

			firstHandlers.get('error')?.(new Error('EPIPE'));

			expect(onExit).not.toHaveBeenCalled();
			expect(onAgentError).not.toHaveBeenCalled();
			expect(processes.get(config.sessionId)).toBe(second);
		});

		it.each([
			['its own', { customEnvVars: { COPILOT_HOME: '/work/copilot' } }, '/work/copilot'],
			[
				'the default, when its own is blank',
				{ customEnvVars: { COPILOT_HOME: '' }, shellEnvVars: { COPILOT_HOME: '/shared/copilot' } },
				nodePath.join(nodeOs.homedir(), '.copilot'),
			],
			[
				"the remote's",
				{ sshRemoteId: 'pve', accountDir: '~/copilot-work', shellEnvVars: { COPILOT_HOME: '/x' } },
				'~/copilot-work',
			],
		])('records the Copilot folder a turn runs in: %s', async (_name, config, expected) => {
			const actual = await vi.importActual<
				typeof import('../../../../main/process-manager/utils/envBuilder')
			>('../../../../main/process-manager/utils/envBuilder');
			vi.mocked(buildChildProcessEnv).mockImplementationOnce(actual.buildChildProcessEnv);
			const manager = new ProcessManager();
			manager.spawn(createBaseConfig({ toolType: 'copilot-cli', ...config }));
			expect(manager.get('test-session')!.accountDir).toBe(expected);
		});

		it.each(['kill', 'stale'])(
			'cleans once when %s replaces a turn parked in Copilot shutdown',
			async (route) => {
				let release!: (result: copilotShutdownWaiter.CopilotShutdownWaitResult) => void;
				const wait = vi
					.spyOn(copilotShutdownWaiter, 'waitForCopilotShutdown')
					.mockImplementationOnce(
						() =>
							new Promise((resolve) => {
								release = resolve;
							})
					);
				try {
					const manager = new ProcessManager();
					manager.spawn(
						createBaseConfig({
							toolType: 'copilot-cli',
							agentSessionId: 'copilot-old',
							prompt: 'first turn',
						})
					);
					const predecessor = manager.get('test-session')!;
					predecessor.tempFiles = ['/tmp/old-prompt.md'];
					predecessor.childProcess!.kill = vi.fn(() => true);
					const close = mockChildProcess.on.mock.calls.find(
						([event]: [string]) => event === 'close'
					)[1];
					close(0);
					await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
					if (route === 'kill') expect(manager.kill('test-session')).toBe(true);
					manager.spawn(createBaseConfig({ prompt: 'second turn' }));
					const successor = manager.get('test-session')!;
					successor.tempFiles = ['/tmp/new-prompt.md'];
					release('timeout');
					await vi.waitFor(() => expect(predecessor.tempFiles).toBeUndefined());
					close(0);
					expect(cleanupTempFiles).toHaveBeenCalledExactlyOnceWith(['/tmp/old-prompt.md']);
					expect(successor.tempFiles).toEqual(['/tmp/new-prompt.md']);
					expect(manager.get('test-session')).toBe(successor);
				} finally {
					wait.mockRestore();
				}
			}
		);

		it('cleans only predecessor files on a superseded close, only once', async () => {
			const ctx = createTestContext();
			ctx.spawner.spawn(createBaseConfig({ prompt: 'first turn' }));
			const predecessor = ctx.processes.get('test-session')!;
			predecessor.tempFiles = ['/tmp/old-image.png', '/tmp/old-prompt.md'];
			const close = mockChildProcess.on.mock.calls.find(
				([event]: [string]) => event === 'close'
			)[1];
			ctx.processes.delete('test-session');
			ctx.spawner.spawn(createBaseConfig({ prompt: 'second turn' }));
			const successor = ctx.processes.get('test-session')!;
			successor.tempFiles = ['/tmp/new-prompt.md'];

			close(143);
			close(143);
			await vi.waitFor(() => expect(predecessor.tempFiles).toBeUndefined());

			expect(cleanupTempFiles).toHaveBeenCalledExactlyOnceWith([
				'/tmp/old-image.png',
				'/tmp/old-prompt.md',
			]);
			expect(predecessor.tempFiles).toBeUndefined();
			expect(successor.tempFiles).toEqual(['/tmp/new-prompt.md']);
			expect(ctx.processes.get('test-session')).toBe(successor);
		});

		it('ignores late stdout/stderr from the killed predecessor', () => {
			const { emitter, bufferManager, first, second } = spawnTwoGenerations();
			const onRawStdout = vi.fn();
			emitter.on('raw-stdout', onRawStdout);

			first.stdout.emit('data', 'stale output from the dead turn');
			first.stderr.emit('data', 'stale stderr');

			expect(onRawStdout).not.toHaveBeenCalled();
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
			expect(second?.stderrBuffer).toBe('');
		});

		it('still reports exit for the current generation', async () => {
			const { emitter, processes, spawner } = createTestContext();
			const baseConfig = createBaseConfig({ prompt: 'only turn' });

			spawner.spawn(baseConfig);
			const handlers = childHandlers(mockChildProcess);
			const onExit = vi.fn();
			emitter.on('exit', onExit);

			handlers.get('close')?.(0);
			// handleExit is async (post-exit reconciliation) - let it settle.
			await vi.waitFor(() => expect(onExit).toHaveBeenCalled());

			expect(onExit).toHaveBeenCalledWith(
				baseConfig.sessionId,
				0,
				undefined,
				expect.objectContaining({ outcome: 'completed' })
			);
			expect(processes.has(baseConfig.sessionId)).toBe(false);
		});
	});

	describe('image handling with non-stream-json agents', () => {
		it('should use file-based image args for agents without stream-json support', () => {
			// Override capabilities for this test
			vi.mocked(getAgentCapabilities).mockReturnValueOnce({
				supportsStreamJsonInput: false,
			} as any);
			vi.mocked(saveImageToTempFile).mockReturnValueOnce('/tmp/maestro-image-0.png');

			const { spawner } = createTestContext();

			spawner.spawn(
				createBaseConfig({
					toolType: 'codex',
					command: 'codex',
					args: ['exec', '--json'],
					images: ['data:image/png;base64,abc123'],
					prompt: 'describe this image',
					imageArgs: (path: string) => ['-i', path],
				})
			);

			const spawnArgs = mockSpawn.mock.calls[0][1] as string[];
			expect(spawnArgs).toContain('-i');
			expect(spawnArgs).toContain('/tmp/maestro-image-0.png');
			// Should NOT have --input-format since this agent doesn't support it
			expect(spawnArgs).not.toContain('--input-format');
		});

		it('should embed Copilot image paths into the prompt when imagePromptBuilder is provided', () => {
			vi.mocked(getAgentCapabilities).mockReturnValueOnce({
				supportsStreamJsonInput: false,
			} as any);
			vi.mocked(saveImageToTempFile).mockReturnValueOnce('/tmp/maestro-image-0.png');

			const { spawner } = createTestContext();

			spawner.spawn(
				createBaseConfig({
					toolType: 'copilot-cli',
					command: 'copilot',
					args: ['--output-format', 'json'],
					images: ['data:image/png;base64,abc123'],
					prompt: 'describe this image',
					imagePromptBuilder: (paths: string[]) =>
						`Use these attached images as context:\n${paths.map((imagePath) => `@${imagePath}`).join('\n')}\n\n`,
					promptArgs: (prompt: string) => ['-p', prompt],
				})
			);

			const spawnArgs = mockSpawn.mock.calls[0][1] as string[];
			expect(spawnArgs).toContain('-p');
			const promptArg = spawnArgs[spawnArgs.indexOf('-p') + 1];
			expect(promptArg).toContain('@/tmp/maestro-image-0.png');
			expect(promptArg).toContain('describe this image');
		});
	});

	describe('resume mode with prompt-embed image handling', () => {
		function spawnWithImages(
			imageResumeMode: 'prompt-embed' | undefined,
			savedPaths: string[],
			overrides: Partial<ProcessConfig>
		) {
			vi.mocked(getAgentCapabilities).mockReturnValueOnce({
				supportsStreamJsonInput: false,
				imageResumeMode,
			} as any);
			for (const p of savedPaths) vi.mocked(saveImageToTempFile).mockReturnValueOnce(p);
			return spawnWith({
				toolType: 'codex',
				command: 'codex',
				args: ['exec', 'resume', 'thread-123', '--json'],
				images: ['data:image/png;base64,abc123'],
				prompt: 'describe this image',
				imageArgs: (path: string) => ['-i', path],
				...overrides,
			});
		}

		it('should embed image paths in prompt when resuming with imageResumeMode=prompt-embed', () => {
			const { spawnArgs } = spawnWithImages('prompt-embed', ['/tmp/maestro-image-0.png'], {});
			expect(spawnArgs).not.toContain('-i');
			expect(spawnArgs).toContain('--');
			const promptArg = spawnArgs[spawnArgs.indexOf('--') + 1];
			expect(promptArg).toContain('[Attached images:');
			expect(promptArg).toContain('/tmp/maestro-image-0.png');
			expect(promptArg).toContain('describe this image');
		});

		it('should use -i flag for initial spawn even when imageResumeMode=prompt-embed', () => {
			const { spawnArgs } = spawnWithImages('prompt-embed', ['/tmp/maestro-image-0.png'], {
				args: ['exec', '--json'],
			});
			expect(spawnArgs).toContain('-i');
			expect(spawnArgs).toContain('/tmp/maestro-image-0.png');
		});

		it('should send modified prompt via stdin in resume mode when promptViaStdin is true', () => {
			const { spawnArgs } = spawnWithImages('prompt-embed', ['/tmp/maestro-image-0.png'], {
				sendPromptViaStdinRaw: true,
			});
			expect(spawnArgs).not.toContain('-i');
			expect(spawnArgs).not.toContain('--');
			const writtenData = mockChildProcess.stdin.write.mock.calls[0][0];
			expect(writtenData).toContain('[Attached images:');
			expect(writtenData).toContain('/tmp/maestro-image-0.png');
			expect(writtenData).toContain('describe this image');
		});

		it('should handle multiple images in resume mode', () => {
			const { spawnArgs } = spawnWithImages(
				'prompt-embed',
				['/tmp/maestro-image-0.png', '/tmp/maestro-image-1.jpg'],
				{
					images: ['data:image/png;base64,abc123', 'data:image/jpeg;base64,def456'],
					prompt: 'compare these images',
				}
			);
			expect(spawnArgs).not.toContain('-i');
			const promptArg = spawnArgs[spawnArgs.indexOf('--') + 1];
			expect(promptArg).toContain('/tmp/maestro-image-0.png');
			expect(promptArg).toContain('/tmp/maestro-image-1.jpg');
			expect(promptArg).toContain('compare these images');
		});

		it('should NOT use prompt-embed when imageResumeMode is undefined', () => {
			const { spawnArgs } = spawnWithImages(undefined, ['/tmp/maestro-image-0.png'], {
				toolType: 'opencode',
				command: 'opencode',
				args: ['run', '--session', 'sess-123', '--format', 'json'],
				imageArgs: (path: string) => ['-f', path],
			});
			expect(spawnArgs).toContain('-f');
			expect(spawnArgs).toContain('/tmp/maestro-image-0.png');
		});
	});

	// ----------------------------------------------------------------
	// Windows batch-file spawning (MAESTRO-Q8)
	//
	// Node.js throws "spawn EINVAL" when asked to spawn a .cmd/.bat file
	// without a shell. npm-installed agent CLIs resolve to such shims on
	// Windows, so the spawner must auto-enable shell for them.
	// ----------------------------------------------------------------
	describe('Windows batch-file handling (MAESTRO-Q8)', () => {
		beforeEach(() => {
			vi.mocked(isWindows).mockReturnValue(true);
		});
		afterEach(() => {
			vi.mocked(isWindows).mockReturnValue(false);
		});
		it('delivers a long OMP prompt as a UTF-8 attachment while preserving launch options and images', async () => {
			await useRealPromptFiles();
			const { spawner, processes } = createTestContext();
			const omp = getAgentDefinition('omp')!;
			const prompt = '---\nPrivate playbook "quoted" & %PATH% 日本語\n'.repeat(1000);
			vi.mocked(getAgentCapabilities).mockReturnValueOnce(getRealAgentCapabilities('omp'));
			vi.mocked(saveImageToTempFile).mockReturnValueOnce('/tmp/maestro-image-0.png');
			spawner.spawn(
				createBaseConfig({
					toolType: 'omp',
					command: 'omp.exe',
					args: [
						'-p',
						'--mode',
						'json',
						'--model',
						'openai-codex/gpt-6.1-sol',
						'--resume',
						'saved-session',
						'--tools',
						'read,grep,glob',
					],
					prompt,
					images: ['data:image/png;base64,abc123'],
					imageArgs: omp.imageArgs,
				})
			);
			const args = mockSpawn.mock.calls[0][1] as string[];
			const promptFile = args.at(-1)!.slice(1);
			try {
				expect(args.slice(0, -1)).toEqual([
					'-p',
					'--mode',
					'json',
					'--model',
					'openai-codex/gpt-6.1-sol',
					'--resume',
					'saved-session',
					'--tools',
					'read,grep,glob',
					'@/tmp/maestro-image-0.png',
				]);
				expect(readFileSync(promptFile, 'utf8')).toBe(prompt);
				expect(processes.get('test-session')?.tempFiles).toContain(promptFile);
				expect(mockChildProcess.stdin.write).not.toHaveBeenCalled();
			} finally {
				if (args.at(-1)!.startsWith('@')) unlinkSync(promptFile);
			}
		});

		it('reports a synchronous spawn failure and removes its temporary prompt attachment', async () => {
			const { spawner, processes } = createTestContext();
			await useRealPromptFiles();
			let promptFile = '';
			mockSpawn.mockImplementationOnce((_command, args: string[]) => {
				promptFile = args.at(-1)!.slice(1);
				throw Object.assign(new Error('spawn ENAMETOOLONG'), { code: 'ENAMETOOLONG' });
			});
			const result = spawner.spawn(
				createBaseConfig({
					toolType: 'omp',
					command: 'omp.exe',
					args: ['-p', '--mode', 'json'],
					prompt: 'Long prompt'.repeat(10000),
				})
			);
			expect(result).toMatchObject({ success: false, pid: -1, error: 'spawn ENAMETOOLONG' });
			await vi.waitFor(() => expect(existsSync(promptFile)).toBe(false));
			expect(processes.has('test-session')).toBe(false);
		});

		it('cleans a failed child attachment and publishes one failure rather than a second close outcome', async () => {
			const { spawner, emitter, processes } = createTestContext();
			await useRealPromptFiles();
			const exit = vi.fn();
			emitter.on('exit', exit);
			spawner.spawn(
				createBaseConfig({
					toolType: 'omp',
					command: 'omp.exe',
					args: ['-p', '--mode', 'json'],
					prompt: 'Prompt content'.repeat(3000),
				})
			);
			const promptFile = processes.get('test-session')!.tempFiles![0];
			const errorHandler = mockChildProcess.on.mock.calls.find(
				([event]: [string]) => event === 'error'
			)[1];
			const closeHandler = mockChildProcess.on.mock.calls.find(
				([event]: [string]) => event === 'close'
			)[1];
			errorHandler(new Error('spawn ENOENT'));
			closeHandler(-1);
			await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(1));
			expect(exit.mock.calls[0].slice(0, 2)).toEqual(['test-session', 1]);
			expect(exit.mock.calls[0][3]).toMatchObject({ outcome: 'crashed', answerCaptured: false });
			expect(processes.has('test-session')).toBe(false);
			await vi.waitFor(() => expect(existsSync(promptFile)).toBe(false));
		});

		it('removes a replaced turn attachment without settling or deleting its live successor', async () => {
			const { spawner, emitter, processes } = createTestContext();
			const exit = vi.fn();
			await useRealPromptFiles();
			emitter.on('exit', exit);
			const config = createBaseConfig({
				toolType: 'omp',
				command: 'omp.exe',
				args: ['-p', '--mode', 'json'],
				prompt: 'First prompt'.repeat(3000),
			});
			spawner.spawn(config);
			const firstChild = mockChildProcess;
			const firstFile = processes.get('test-session')!.tempFiles![0];
			spawner.spawn({ ...config, prompt: 'Successor prompt'.repeat(3000) });
			const successor = processes.get('test-session')!;
			const secondFile = successor.tempFiles![0];
			try {
				firstChild.on.mock.calls.find(([event]: [string]) => event === 'close')[1](143);
				await vi.waitFor(() => expect(existsSync(firstFile)).toBe(false));
				expect(existsSync(secondFile)).toBe(true);
				expect(processes.get('test-session')).toBe(successor);
				expect(exit).not.toHaveBeenCalled();
			} finally {
				unlinkSync(secondFile);
			}
		});

		it('does not report success when Node returns a pidless child', () => {
			const { spawner } = createTestContext();
			mockSpawn.mockImplementationOnce(() => ({ ...createMockChildProcess(), pid: undefined }));
			const result = spawner.spawn(createBaseConfig({ command: 'missing.exe', prompt: 'hello' }));
			expect(result).toMatchObject({ success: false, pid: -1 });
		});

		it('cleans its prompt file when spawning throws before lifecycle handlers exist', () => {
			const { spawner } = createTestContext();
			const omp = getAgentDefinition('omp')!;
			vi.mocked(savePromptToTempFile).mockReturnValueOnce('/tmp/unstarted-prompt.md');
			mockSpawn.mockImplementationOnce(() => {
				throw new Error('Invalid spawn argument');
			});
			const result = spawner.spawn(
				createBaseConfig({
					toolType: 'omp',
					command: 'omp.exe',
					prompt: 'x'.repeat(30_000),
					promptFileArgs: omp.promptFileArgs,
				})
			);
			expect(result.success).toBe(false);
			expect(cleanupTempFiles).toHaveBeenCalledExactlyOnceWith(['/tmp/unstarted-prompt.md']);
		});

		it('delivers a long omp prompt through a temp file instead of argv (ENAMETOOLONG)', () => {
			// PowerShell caps the command line near 32K; the embedded system prompt alone
			// pushes a one-line task past it. omp reads an @file message, so use that.
			const { spawner } = createTestContext();
			const omp = getAgentDefinition('omp')!;
			const prompt = 'x'.repeat(30_000);
			spawner.spawn(
				createBaseConfig({
					toolType: 'omp',
					command: 'omp.exe',
					args: [...omp.batchModePrefix!, ...omp.jsonOutputArgs!],
					promptFileArgs: omp.promptFileArgs,
					prompt,
				})
			);
			const args = mockSpawn.mock.calls[0][1] as string[];
			expect(args).toEqual(['-p', '--mode', 'json', '@C:\\tmp\\maestro-prompt-1.md']);
			expect(args.join(' ')).not.toContain('xxxx');
		});

		it.each([false, true])(
			'delivers a long image turn through a prompt file (embedded=%s)',
			(embedded) => {
				const { spawner, processes } = createTestContext();
				const omp = getAgentDefinition('omp')!;
				const prompt = 'x'.repeat(30_000);
				vi.mocked(getAgentCapabilities).mockReturnValueOnce(getRealAgentCapabilities('omp'));
				vi.mocked(saveImageToTempFile).mockReturnValue('/tmp/image.png');
				vi.mocked(savePromptToTempFile).mockReturnValueOnce('/tmp/prompt.md');
				spawner.spawn(
					createBaseConfig({
						toolType: 'omp',
						command: 'omp.exe',
						args: [...omp.batchModePrefix!, ...omp.jsonOutputArgs!],
						promptFileArgs: omp.promptFileArgs,
						prompt,
						images: ['data:image/png;base64,abc123'],
						imageArgs: (file) => ['--image', file],
						imagePromptBuilder: embedded
							? (files) => 'Images: ' + files.join(', ') + '\n'
							: undefined,
					})
				);
				const args = mockSpawn.mock.calls[0][1] as string[];
				expect(args.at(-1)).toBe('@/tmp/prompt.md');
				expect(args.at(-2)).not.toBe('--');
				expect(args.join(' ')).not.toContain(prompt);
				if (embedded) {
					expect(savePromptToTempFile).toHaveBeenCalledWith('Images: /tmp/image.png\n' + prompt);
				} else {
					expect(args).toContain('--image');
					expect(args).toContain('/tmp/image.png');
					expect(savePromptToTempFile).toHaveBeenCalledWith(prompt);
				}
				expect(processes.get('test-session')?.tempFiles).toEqual([
					'/tmp/image.png',
					'/tmp/prompt.md',
				]);
			}
		);

		it('keeps a short omp prompt on argv', () => {
			const { spawner } = createTestContext();
			const omp = getAgentDefinition('omp')!;
			spawner.spawn(
				createBaseConfig({
					toolType: 'omp',
					command: 'omp.exe',
					args: [...omp.batchModePrefix!],
					promptFileArgs: omp.promptFileArgs,
					prompt: 'short task',
				})
			);
			const args = mockSpawn.mock.calls[0][1] as string[];
			expect(args).toEqual(['-p', '--', 'short task']);
		});

		it('delivers quoted or multiline Windows omp prompts through a temp file so shell escaping cannot split them into multiple turns', () => {
			const { spawner } = createTestContext();
			const omp = getAgentDefinition('omp')!;
			const prompt = 'Run `node -e "console.error(\'boom\'); process.exit(1)"`\nand report back.';
			spawner.spawn(
				createBaseConfig({
					toolType: 'omp',
					command: 'omp.exe',
					args: [...omp.batchModePrefix!, ...omp.jsonOutputArgs!],
					promptFileArgs: omp.promptFileArgs,
					prompt,
				})
			);
			const args = mockSpawn.mock.calls[0][1] as string[];
			expect(args).toEqual(['-p', '--mode', 'json', '@C:\\tmp\\maestro-prompt-1.md']);
			expect(savePromptToTempFile).toHaveBeenCalledWith(prompt);
		});

		it('delivers a long Hermes query through stdin with explicit one-shot query selection', () => {
			const { spawner } = createTestContext();
			const hermes = getAgentDefinition('hermes')!;
			const capabilities = getRealAgentCapabilities('hermes');
			vi.mocked(getAgentCapabilities).mockReturnValueOnce(capabilities);
			const prompt = 'Private playbook text "quoted" & %PATH% 日本語\n'.repeat(1000);
			spawner.spawn(
				createBaseConfig({
					toolType: 'hermes',
					command: 'hermes.cmd',
					args: [...hermes.batchModePrefix!, ...hermes.batchModeArgs!],
					promptArgs: hermes.promptArgs,
					prompt,
					sendPromptViaStdinRaw: capabilities.supportsPromptViaStdin,
				})
			);
			const args = mockSpawn.mock.calls[0][1] as string[];
			expect(args).toEqual(['chat', '-Q', '--yolo', '--query-file', '-']);
			expect(mockChildProcess.stdin.write).toHaveBeenCalledExactlyOnceWith(
				prompt,
				expect.any(Function)
			);
			expect(mockChildProcess.stdin.end).toHaveBeenCalledOnce();
		});

		// MAESTRO-NM / MAESTRO-16E: `agy -p <prompt>` overran the Windows command
		// line limit (spawn ENAMETOOLONG). Antigravity reads the prompt as one
		// stream-json line on stdin instead, and drops any prompt given by flag.
		it('delivers a long Antigravity prompt as one stream-json line on stdin (MAESTRO-NM)', () => {
			const { spawner } = createTestContext();
			const agy = getAgentDefinition('antigravity')!;
			const capabilities = getRealAgentCapabilities('antigravity');
			expect(capabilities.supportsPromptViaStdin).toBe(true);
			vi.mocked(getAgentCapabilities).mockReturnValueOnce(capabilities);
			const prompt = 'Private playbook text "quoted" & %PATH% 日本語\n'.repeat(1000);
			spawner.spawn(
				createBaseConfig({
					toolType: 'antigravity',
					command: 'C:\\agy\\bin\\agy.exe',
					args: [...agy.batchModeArgs!, ...agy.jsonOutputArgs!],
					promptArgs: agy.promptArgs,
					prompt,
					sendPromptViaStdinRaw: capabilities.supportsPromptViaStdin,
				})
			);
			const args = mockSpawn.mock.calls[0][1] as string[];
			expect(args).toEqual([
				'--dangerously-skip-permissions',
				'--output-format',
				'stream-json',
				'--input-format',
				'stream-json',
			]);
			expect(args).not.toContain('-p');
			expect(mockChildProcess.stdin.write).toHaveBeenCalledExactlyOnceWith(
				JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n',
				expect.any(Function)
			);
			const line = vi.mocked(mockChildProcess.stdin.write).mock.calls[0][0] as string;
			expect(line.indexOf('\n')).toBe(line.length - 1);
			expect(JSON.parse(line)).toEqual({ event: 'user', message: { content: prompt } });
			// Closing stdin is what lets agy exit after the turn.
			expect(mockChildProcess.stdin.end).toHaveBeenCalledOnce();
		});

		it('keeps writing plain text for a stdin agent with no stdin line format', () => {
			const { spawner } = createTestContext();
			const codex = getAgentDefinition('codex')!;
			expect(codex.stdinPromptEncoder).toBeUndefined();
			vi.mocked(getAgentCapabilities).mockReturnValueOnce(getRealAgentCapabilities('codex'));
			spawner.spawn(
				createBaseConfig({
					toolType: 'codex',
					command: 'codex.cmd',
					args: ['exec', '--json'],
					prompt: 'plain prompt',
					sendPromptViaStdinRaw: true,
				})
			);
			expect(mockSpawn.mock.calls[0][1]).toEqual(['exec', '--json']);
			expect(mockChildProcess.stdin.write).toHaveBeenCalledExactlyOnceWith(
				'plain prompt',
				expect.any(Function)
			);
		});

		it.each([false, true])('keeps prompt content out of spawn diagnostics (stdin=%s)', (stdin) => {
			const { spawner } = createTestContext();
			const secret = 'PRIVATE_HERMES_PROMPT_CONTENT';
			spawner.spawn(
				createBaseConfig({
					toolType: 'hermes',
					command: 'hermes.cmd',
					args: ['chat', '-Q', '--yolo'],
					promptArgs: getAgentDefinition('hermes')!.promptArgs,
					prompt: secret,
					sendPromptViaStdinRaw: stdin,
				})
			);
			expect(mockSpawn).toHaveBeenCalledOnce();
			for (const level of ['info', 'debug', 'warn', 'error'] as const) {
				expect(JSON.stringify(vi.mocked(logger[level]).mock.calls)).not.toContain(secret);
			}
		});
		it.each([
			{
				label: 'auto-enables shell for a .cmd command on Windows',
				windows: true,
				command: 'claude.cmd',
				expectedShell: true,
				expectedCommand: 'claude.cmd',
			},
			{
				label: 'auto-enables shell for a .bat command on Windows',
				windows: true,
				command: 'agent.bat',
				expectedShell: true,
				expectedCommand: 'agent.bat',
			},
			{
				label: 'quotes a batch-file command path that contains spaces',
				windows: true,
				command: 'C:\\Users\\First Last\\AppData\\Roaming\\npm\\claude.cmd',
				expectedShell: true,
				expectedCommand: '"C:\\Users\\First Last\\AppData\\Roaming\\npm\\claude.cmd"',
			},
			{
				label: 'does not quote a batch-file command path without spaces',
				windows: true,
				command: 'C:\\npm\\claude.cmd',
				expectedShell: true,
				expectedCommand: 'C:\\npm\\claude.cmd',
			},
			{
				label: 'does not auto-enable shell for a .cmd command off Windows',
				windows: false,
				command: 'claude.cmd',
				expectedShell: false,
				expectedCommand: 'claude.cmd',
			},
		])('$label', ({ windows, command, expectedShell, expectedCommand }) => {
			vi.mocked(isWindows).mockReturnValue(windows);
			const { spawnCommand, spawnOptions } = spawnWith({ command });
			expect(spawnOptions.shell).toBe(expectedShell);
			expect(spawnCommand).toBe(expectedCommand);
		});
	});

	describe('agentSessionId seeding (for resumed sessions)', () => {
		it.each([
			[
				'seeds managedProcess.agentSessionId from config when provided (Copilot resume)',
				['--output-format', 'json', '--resume=cp-resumed-1'],
				'follow-up question',
				'cp-resumed-1',
			],
			[
				'leaves managedProcess.agentSessionId undefined for fresh sessions (will be set from stdout later)',
				['--output-format', 'json'],
				'first message',
				undefined,
			],
		])('%s', (_label, args, prompt, agentSessionId) => {
			const { proc } = spawnWith({
				toolType: 'copilot-cli',
				command: 'copilot',
				args,
				prompt,
				agentSessionId,
			});
			expect(proc?.agentSessionId).toBe(agentSessionId);
		});
	});

	// Claude reports its cost as a running SESSION total; the spawn hands the
	// parser the total the resumed transcript held, so it can report the turn's.
	describe('Claude session cost baseline', () => {
		const primedParser = () => {
			const primeResumedSession = vi.fn();
			vi.mocked(createOutputParser).mockReturnValueOnce({
				agentId: 'claude-code',
				parseJsonLine: vi.fn(),
				extractUsage: vi.fn(),
				extractSessionId: vi.fn(),
				extractSlashCommands: vi.fn(),
				isResultMessage: vi.fn(),
				detectErrorFromLine: vi.fn(),
				detectErrorFromExit: vi.fn(() => null),
				primeResumedSession,
			} as any);
			return primeResumedSession;
		};

		it("primes a resumed turn with the transcript's last cost-state row", async () => {
			const actualFs = await vi.importActual('fs');
			const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'spawner-cost-'));
			try {
				const cwd = nodePath.join(root, 'proj');
				const projectDir = nodePath.join(
					root,
					'cfg',
					'projects',
					cwd.replace(/[^a-zA-Z0-9]/g, '-')
				);
				nodeFs.mkdirSync(projectDir, { recursive: true });
				actualFs.writeFileSync(
					nodePath.join(projectDir, 'sid-1.jsonl'),
					JSON.stringify({ type: 'cost-state', totalCostUSD: 0.5, modelUsage: {} }) + '\n'
				);
				vi.mocked(buildChildProcessEnv).mockReturnValueOnce({
					PATH: '/usr/bin',
					CLAUDE_CONFIG_DIR: nodePath.join(root, 'cfg'),
				});
				const prime = primedParser();
				const { spawner } = createTestContext();

				spawner.spawn(
					createBaseConfig({ cwd, args: ['--print', '--resume', 'sid-1'], prompt: 'next' })
				);

				expect(prime).toHaveBeenCalledWith('sid-1', { totalCostUSD: 0.5, modelUsage: {} });
			} finally {
				nodeFs.rmSync(root, { recursive: true, force: true });
			}
		});

		it('primes a remote resumed turn with an unknown baseline', () => {
			const prime = primedParser();
			const { spawner } = createTestContext();

			spawner.spawn(
				createBaseConfig({ agentSessionId: 'sid-2', sshRemoteId: 'remote-1', prompt: 'next' })
			);

			expect(prime).toHaveBeenCalledWith('sid-2', undefined);
		});

		it('does not prime a fresh session', () => {
			const prime = primedParser();
			const { spawner } = createTestContext();

			spawner.spawn(createBaseConfig({ args: ['--print', '--session-id', 'new'], prompt: 'hi' }));

			expect(prime).not.toHaveBeenCalled();
		});
	});
});
