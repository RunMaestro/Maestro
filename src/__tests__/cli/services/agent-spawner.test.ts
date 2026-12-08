/**
 * @file agent-spawner.test.ts
 * @description Tests for the agent-spawner CLI service
 *
 * Tests all exported functions and internal utilities:
 * - Document reading and task counting
 * - Document reading and task extraction
 * - Checkbox manipulation (uncheckAllTasks)
 * - Document writing
 * - Claude detection and spawning
 * - UUID generation
 * - PATH expansion
 * - Executable detection
 */

import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { StringDecoder } from 'string_decoder';
import { DEFAULT_STDERR_TAIL_LIMIT } from '../../../shared/maestro-lib/run/start-turn';
import { CODEX_STARTUP_TIMEOUT_MS } from '../../../shared/plugins/headless-agent-timeouts';

// Create mock spawn function at module level
const mockSpawnNativeSdkAgent = vi.hoisted(() => vi.fn());
vi.mock('../../../cli/services/native-sdk-agent', () => ({
	spawnNativeSdkAgent: mockSpawnNativeSdkAgent,
}));
const mockSpawn = vi.fn();
const mockStdin = {
	end: vi.fn(),
	write: vi.fn(),
	// The run layer listens for stdin errors (EPIPE), as on a real stream.
	on: vi.fn(),
};
// `setEncoding` is part of a real child stream: the spawner decodes there
// rather than per chunk, so a multibyte character split across two reads
// survives. Emitting strings from these fakes mirrors that.
const mockStdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn(), destroy: vi.fn() });
const mockStderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn(), destroy: vi.fn() });
const mockKill = vi.fn();
const mockChild = Object.assign(new EventEmitter(), {
	stdin: mockStdin,
	stdout: mockStdout,
	stderr: mockStderr,
	kill: mockKill,
	// A running child, as Node reports one: the stop ladder signals only a
	// process whose exit state is still null.
	exitCode: null as number | null,
	signalCode: null as NodeJS.Signals | null,
});

/**
 * How the harness answers the PATH lookup.
 *
 * Every LOCAL agent spawn resolves its binary before exec'ing it (#1608), and
 * the CLI resolves it through the library's `checkBinaryExists`, the same
 * lookup the desktop uses. That lookup's own rules (known install locations,
 * `which` / `where`, the Windows .exe/.cmd choice) are covered in
 * path-prober.test.ts, so here it answers from this resolver. Detection tests
 * set it to describe what the lookup found.
 */
type PathProbeResolver = (binary: string) => string | undefined;
const DEFAULT_PATH_PROBE: PathProbeResolver = (binary) => `/usr/local/bin/${binary}`;
let pathProbeResolver: PathProbeResolver = DEFAULT_PATH_PROBE;

const mockCheckBinaryExists = vi.fn();
function answerPathProbe(binary: string) {
	const resolved = pathProbeResolver(binary);
	return Promise.resolve(resolved ? { exists: true, path: resolved } : { exists: false });
}

vi.mock('../../../shared/maestro-lib/launch/path-prober', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../shared/maestro-lib/launch/path-prober')>();
	return {
		...actual,
		checkBinaryExists: (binary: string) => mockCheckBinaryExists(binary),
	};
});

// Mock child_process before imports
vi.mock('child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('child_process')>();
	return {
		...actual,
		spawn: (...args: unknown[]) => mockSpawn(...args),
		default: {
			...actual,
			spawn: (...args: unknown[]) => mockSpawn(...args),
		},
	};
});

// Mock fs module
vi.mock('fs', async () => {
	const actual = await vi.importActual<typeof import('fs')>('fs');
	const mocked = {
		...actual,
		readFileSync: vi.fn(),
		writeFileSync: vi.fn(),
		existsSync: vi.fn(() => false),
		// Default to "maestro-p not found" so Claude spawns resolve to API unless a
		// test opts into the TUI by making this succeed. Mirrors production, where
		// getCliMaestroPBinPath()/fileExists gate the interactive path.
		accessSync: vi.fn(() => {
			throw new Error('ENOENT');
		}),
		readdirSync: vi.fn(() => []),
		mkdirSync: vi.fn(),
		createWriteStream: vi.fn(
			() =>
				({
					write: vi.fn(),
					end: vi.fn(),
				}) as any
		),
		promises: {
			...actual.promises,
			stat: vi.fn(),
			access: vi.fn(),
			readdir: vi.fn(),
		},
		constants: {
			X_OK: 1,
		},
	};
	return {
		...mocked,
		default: mocked,
	};
});

// Mock os module
vi.mock('os', async () => {
	const actual = await vi.importActual<typeof import('os')>('os');
	const mocked = {
		...actual,
		homedir: vi.fn(() => '/Users/testuser'),
		// The real temp folder: a Grok turn writes its private prompt file there
		// (the shared prompt-file sink opens it with real fs), and a literal
		// '/tmp' is a drive-relative folder the Windows runner does not have.
		tmpdir: vi.fn(() => actual.tmpdir()),
	};
	return {
		...mocked,
		default: mocked,
	};
});

// Mock storage service
const mockGetAgentCustomPath = vi.fn();
const mockReadAgentConfig = vi.fn<(toolType: string) => Record<string, unknown>>(() => ({}));
const mockReadSshRemotes = vi.fn<() => unknown[]>(() => []);
// The user's OpenCode deny rules come from their real config files; keep the
// developer's own ~/.config/opencode out of these tests (#2265).
vi.mock('../../../main/agents/opencode-config', () => ({
	withOpenCodeUserDenyRules: vi.fn(async (env: Record<string, string | undefined>) => env),
}));

vi.mock('../../../cli/services/storage', () => ({
	getAgentCustomPath: (...args: unknown[]) => mockGetAgentCustomPath(...args),
	readAgentConfig: (toolType: string) => mockReadAgentConfig(toolType),
	readSshRemotes: () => mockReadSshRemotes(),
}));

// The agent's model source: how its source is looked up is run-on.test.ts's
// business. Here the answer is decided, and the tests say what the spawner does
// with it. By default the agent has none.
const mockPrepareCliRunOn = vi.fn();
vi.mock('../../../cli/services/run-on', () => ({
	prepareCliRunOn: (...args: unknown[]) => mockPrepareCliRunOn(...args),
}));

// Mock SSH wrapper so SSH tests don't need real ssh/bash on the test machine
const mockWrapSpawnWithSsh = vi.fn();
vi.mock('../../../shared/maestro-lib/launch/ssh-spawn-wrapper', () => ({
	wrapSpawnWithSsh: (...args: unknown[]) => mockWrapSpawnWithSsh(...args),
}));

import {
	readDocAndCountTasks,
	readDocAndGetTasks,
	uncheckAllTasks,
	writeDoc,
	getClaudeCommand,
	detectClaude,
	detectAgent,
	getAgentCommand,
	resolveCliBatchModeArgs,
	spawnAgent,
	AgentResult,
} from '../../../cli/services/agent-spawner';
import { withOpenCodeUserDenyRules } from '../../../main/agents/opencode-config';
import { getAgentDefinition } from '../../../main/agents/definitions';
import { isolateAgentEnv } from '../../helpers/agentEnvIsolation';
import {
	GROK_SYNTHETIC_ROUNDS,
	GROK_SYNTHETIC_SESSION_ID,
	grokSyntheticStream,
	rechunk,
} from '../../helpers/grokSyntheticStream';
// Static, so they share one module instance with the statically imported
// `spawnAgent` above; other suites here call `vi.resetModules()`.
import { getEffortRejection, resetEffortRejections } from '../../../shared/effortRejection';
import { resolveEffortLevel } from '../../../shared/modelTiers';
import { embedSystemPromptInPrompt } from '../../../shared/embeddedSystemPrompt';
import * as remoteSignal from '../../../shared/maestro-lib/control/ssh-remote-signal';

vi.mock('../../../shared/maestro-lib/control/ssh-remote-signal', async (importOriginal) => ({
	...(await importOriginal<
		typeof import('../../../shared/maestro-lib/control/ssh-remote-signal')
	>()),
	signalRemoteAgent: vi.fn(),
}));

const hostPlatform = process.platform;

describe('agent-spawner', () => {
	it.each(['claude-code', 'codex'] as const)(
		'rejects invalid idle supervision before %s can start a child',
		async (provider) => {
			const onProcessStarted = vi.fn();
			for (const timeoutMs of [0, -1, NaN, Infinity]) {
				await expect(
					spawnAgent(provider, '/project', 'prompt', undefined, {
						timeoutMs,
						idle: { warnMs: 1, idleMs: 2, toolMs: 3 },
						onProcessStarted,
					})
				).rejects.toThrow('Invalid headless idle profile');
			}
			await expect(
				spawnAgent(provider, '/project', 'prompt', undefined, {
					timeoutMs: 100,
					idle: { warnMs: 3, idleMs: 2, toolMs: 3 },
					onProcessStarted,
				})
			).rejects.toThrow('Invalid headless idle profile');
			expect(onProcessStarted).not.toHaveBeenCalled();
			expect(mockSpawn).not.toHaveBeenCalled();
		}
	);

	beforeEach(() => {
		vi.clearAllMocks();
		// Reset mock child emitter for each test
		mockStdout.removeAllListeners();
		mockStderr.removeAllListeners();
		(mockChild as EventEmitter).removeAllListeners();
		mockGetAgentCustomPath.mockReturnValue(undefined);
		mockReadAgentConfig.mockReturnValue({});
		mockPrepareCliRunOn.mockResolvedValue({ kind: 'none' });
		// The remote the SSH tests point at. The launch plan resolves it before
		// the wrapper runs, so a remote missing from this list is an error.
		mockReadSshRemotes.mockReturnValue([
			{
				id: 'r1',
				name: 'r1',
				host: 'remotehost',
				port: 22,
				username: 'dev',
				privateKeyPath: '',
				enabled: true,
			},
		]);
		mockWrapSpawnWithSsh.mockReset();
		pathProbeResolver = DEFAULT_PATH_PROBE;
		mockCheckBinaryExists.mockImplementation(answerPathProbe);
		// The host decides how a prompt travels: on Windows an agent that reads
		// stdin gets it there, everywhere else it goes on the command line. The
		// tests below describe the command line, so they pin a POSIX host; the
		// Windows cases set `win32` themselves.
		Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
	});

	afterEach(() => {
		Object.defineProperty(process, 'platform', { value: hostPlatform, configurable: true });
		vi.restoreAllMocks();
	});

	describe('readDocAndCountTasks', () => {
		it('should count unchecked tasks in a document', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(`
# Task List

- [ ] First task
- [ ] Second task
- [x] Completed task
- [ ] Third task
      `);

			const result = readDocAndCountTasks('/playbooks', 'tasks');

			expect(result.taskCount).toBe(3);
			expect(result.content).toContain('First task');
		});

		it('should return zero count for document with no unchecked tasks', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(`
# Task List

- [x] Completed task
- [x] Another completed
      `);

			const result = readDocAndCountTasks('/playbooks', 'tasks');

			expect(result.taskCount).toBe(0);
		});

		it('should return empty content and zero count when file does not exist', () => {
			vi.mocked(fs.readFileSync).mockImplementation(() => {
				throw new Error('ENOENT');
			});

			const result = readDocAndCountTasks('/playbooks', 'missing');

			expect(result.content).toBe('');
			expect(result.taskCount).toBe(0);
			expect(result.missingPath).toBeUndefined();
		});

		it('names the path it tried when the file does not exist', () => {
			vi.mocked(fs.readFileSync).mockImplementation(() => {
				throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
			});

			const result = readDocAndCountTasks('/playbooks', 'sub/missing');

			expect(result).toEqual({
				content: '',
				taskCount: 0,
				missingPath: '/playbooks/sub/missing.md',
			});
		});

		it('should handle various checkbox formats', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(`
- [ ] Basic unchecked
  - [ ] Nested unchecked
    - [ ] Deeply nested
- [ ]    Extra spaces after checkbox
      `);

			const result = readDocAndCountTasks('/playbooks', 'tasks');

			expect(result.taskCount).toBe(4);
		});

		it('should append .md extension to filename', () => {
			vi.mocked(fs.readFileSync).mockReturnValue('- [ ] Task');

			readDocAndCountTasks('/playbooks', 'tasks');

			expect(fs.readFileSync).toHaveBeenCalledWith('/playbooks/tasks.md', 'utf-8');
		});

		it('should handle document with only whitespace', () => {
			vi.mocked(fs.readFileSync).mockReturnValue('   \n  \n   ');

			const result = readDocAndCountTasks('/playbooks', 'empty');

			expect(result.taskCount).toBe(0);
			expect(result.content).toBe('   \n  \n   ');
		});

		it('should count tasks with varying indentation levels', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(`
- [ ] No indent
 - [ ] One space
  - [ ] Two spaces
   - [ ] Three spaces
    - [ ] Four spaces
      `);

			const result = readDocAndCountTasks('/playbooks', 'indented');

			expect(result.taskCount).toBe(5);
		});

		it('should not count tasks with text before checkbox', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(`
text - [ ] This should not count
- [ ] This should count
      `);

			const result = readDocAndCountTasks('/playbooks', 'mixed');

			// The regex only matches lines starting with optional whitespace then -
			expect(result.taskCount).toBe(1);
		});

		it('should count empty checkbox tasks', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(`
- [ ]
- [ ] Task with content
      `);

			const result = readDocAndCountTasks('/playbooks', 'empty-tasks');

			// Empty checkbox line might not match due to regex requiring content
			// Let's verify behavior
			expect(result.taskCount).toBeGreaterThanOrEqual(1);
		});
	});

	describe('readDocAndGetTasks', () => {
		it('should extract task text from unchecked items', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(`
# Task List

- [ ] First task
- [ ] Second task with details
- [x] Completed task (should not appear)
- [ ] Third task
      `);

			const result = readDocAndGetTasks('/playbooks', 'tasks');

			expect(result.tasks).toEqual(['First task', 'Second task with details', 'Third task']);
		});

		it('should return empty array for document with no unchecked tasks', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(`
# All Done!

- [x] Completed
      `);

			const result = readDocAndGetTasks('/playbooks', 'tasks');

			expect(result.tasks).toEqual([]);
		});

		it('should return empty content and tasks when file does not exist', () => {
			vi.mocked(fs.readFileSync).mockImplementation(() => {
				throw new Error('ENOENT');
			});

			const result = readDocAndGetTasks('/playbooks', 'missing');

			expect(result.content).toBe('');
			expect(result.tasks).toEqual([]);
		});

		it('should trim task text properly', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(`
- [ ]    Task with leading spaces
- [ ] Task with trailing spaces
      `);

			const result = readDocAndGetTasks('/playbooks', 'tasks');

			expect(result.tasks[0]).toBe('Task with leading spaces');
			expect(result.tasks[1]).toBe('Task with trailing spaces');
		});

		it('should preserve task content with special characters', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(`
- [ ] Task with "quotes" and 'apostrophes'
- [ ] Task with code: \`npm install\`
- [ ] Task with **bold** and *italic*
- [ ] Task with emoji 🚀
      `);

			const result = readDocAndGetTasks('/playbooks', 'special');

			expect(result.tasks).toHaveLength(4);
			expect(result.tasks[0]).toContain('"quotes"');
			expect(result.tasks[3]).toContain('🚀');
		});

		it('should handle nested tasks', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(`
- [ ] Parent task
  - [ ] Child task
    - [ ] Grandchild task
      `);

			const result = readDocAndGetTasks('/playbooks', 'nested');

			expect(result.tasks).toEqual(['Parent task', 'Child task', 'Grandchild task']);
		});

		it('should append .md extension to filename', () => {
			vi.mocked(fs.readFileSync).mockReturnValue('- [ ] Task');

			readDocAndGetTasks('/playbooks', 'tasks');

			expect(fs.readFileSync).toHaveBeenCalledWith('/playbooks/tasks.md', 'utf-8');
		});
	});

	describe('uncheckAllTasks', () => {
		it('should uncheck all checked tasks', () => {
			const content = `
# Task List

- [x] First completed
- [X] Second completed (uppercase)
- [ ] Already unchecked
- [x] Third completed
      `;

			const result = uncheckAllTasks(content);

			expect(result).not.toContain('[x]');
			expect(result).not.toContain('[X]');
			expect(result.match(/\[ \]/g)?.length).toBe(4);
		});

		it('should preserve indentation', () => {
			const content = `
  - [x] Indented task
    - [x] Nested task
      `;

			const result = uncheckAllTasks(content);

			expect(result).toContain('  - [ ] Indented task');
			expect(result).toContain('    - [ ] Nested task');
		});

		it('should not modify non-list checkbox patterns', () => {
			const content = `
# Title

Some text with [x] in it that's not a checkbox

- [x] Real checkbox
      `;

			const result = uncheckAllTasks(content);

			// The inline [x] should not be changed - only list item checkboxes
			expect(result).toContain('# Title');
			expect(result).toContain('Some text with [x] in it');
			expect(result).toContain('- [ ] Real checkbox');
		});

		it('should handle empty content', () => {
			expect(uncheckAllTasks('')).toBe('');
		});

		it('should handle content with no checkboxes', () => {
			const content = '# Just a title\n\nSome text';
			expect(uncheckAllTasks(content)).toBe(content);
		});

		it('should handle mixed checked and unchecked tasks', () => {
			const content = `
- [x] Done
- [ ] Not done
- [X] Also done
- [ ] Also not done
      `;

			const result = uncheckAllTasks(content);

			// All should be unchecked now
			const checkboxMatches = result.match(/- \[.\]/g) || [];
			expect(checkboxMatches.every((m) => m === '- [ ]')).toBe(true);
		});

		it('should handle multiline content correctly', () => {
			const content = `# Project Tasks

## Phase 1
- [x] Setup repository
- [x] Initialize project
- [ ] Configure CI/CD

## Phase 2
- [x] Implement feature A
- [ ] Implement feature B
- [x] Write tests
`;

			const result = uncheckAllTasks(content);

			expect(result).toContain('## Phase 1');
			expect(result).toContain('## Phase 2');
			expect(result).not.toContain('[x]');
			expect(result).not.toContain('[X]');
		});

		it('should preserve other markdown formatting', () => {
			const content = `
**Bold text**
*Italic text*
\`code\`
> Blockquote
- [x] Task

1. Numbered item
2. Another item
      `;

			const result = uncheckAllTasks(content);

			expect(result).toContain('**Bold text**');
			expect(result).toContain('*Italic text*');
			expect(result).toContain('`code`');
			expect(result).toContain('> Blockquote');
			expect(result).toContain('1. Numbered item');
		});

		it('should handle Windows line endings', () => {
			const content = '- [x] Task 1\r\n- [x] Task 2\r\n';

			const result = uncheckAllTasks(content);

			expect(result).toContain('- [ ] Task 1');
			expect(result).toContain('- [ ] Task 2');
		});

		it('should handle tasks with no space after checkbox', () => {
			// Edge case: malformed checkbox
			const content = '- [x]Task without space';

			const result = uncheckAllTasks(content);

			// The regex requires - [x] pattern at line start
			expect(result).toContain('- [ ]Task without space');
		});
	});

	describe('writeDoc', () => {
		it('should write content to file', () => {
			writeDoc('/playbooks', 'tasks.md', '# New Content');

			expect(fs.writeFileSync).toHaveBeenCalledWith(
				'/playbooks/tasks.md',
				'# New Content',
				'utf-8'
			);
		});

		it('should write to correct path', () => {
			writeDoc('/path/to/folder', 'doc.md', 'content');

			expect(fs.writeFileSync).toHaveBeenCalledWith('/path/to/folder/doc.md', 'content', 'utf-8');
		});

		it('should handle empty content', () => {
			writeDoc('/playbooks', 'empty.md', '');

			expect(fs.writeFileSync).toHaveBeenCalledWith('/playbooks/empty.md', '', 'utf-8');
		});

		it('should handle content with special characters', () => {
			const content = '# Title\n\n- [ ] Task with "quotes" and \'apostrophes\' and `code`';

			writeDoc('/playbooks', 'special.md', content);

			expect(fs.writeFileSync).toHaveBeenCalledWith('/playbooks/special.md', content, 'utf-8');
		});

		it('should handle unicode content', () => {
			const content = '# 任务列表\n\n- [ ] 任务一 🚀';

			writeDoc('/playbooks', 'unicode.md', content);

			expect(fs.writeFileSync).toHaveBeenCalledWith('/playbooks/unicode.md', content, 'utf-8');
		});

		it('should concatenate folder and filename with slash', () => {
			writeDoc('/some/path', 'file.md', 'content');

			const calledPath = (fs.writeFileSync as Mock).mock.calls[0][0];
			expect(calledPath).toBe('/some/path/file.md');
		});
	});

	describe('getClaudeCommand', () => {
		it('should return a non-empty string', () => {
			const command = getClaudeCommand();
			expect(typeof command).toBe('string');
			expect(command.length).toBeGreaterThan(0);
		});

		it('should return default command when no cached path', () => {
			// Before any detection is done, should return default 'claude'
			const command = getClaudeCommand();
			// Either 'claude' or a cached path
			expect(command).toBeTruthy();
		});
	});

	describe('detectClaude', () => {
		beforeEach(() => {
			// Reset the cached path by reimporting
			vi.resetModules();
		});

		it('should detect Claude with custom path from settings', async () => {
			// Mock custom path from settings
			mockGetAgentCustomPath.mockReturnValue('/custom/path/to/claude');

			// Mock file exists and is executable
			vi.mocked(fs.promises.stat).mockResolvedValue({
				isFile: () => true,
			} as fs.Stats);
			vi.mocked(fs.promises.access).mockResolvedValue(undefined);

			// Re-import to get fresh module without cached path
			const { detectClaude: freshDetectClaude } =
				await import('../../../cli/services/agent-spawner');

			const result = await freshDetectClaude();

			expect(result.available).toBe(true);
			expect(result.path).toBe('/custom/path/to/claude');
			expect(result.source).toBe('settings');
		});

		it('should fall back to PATH detection when custom path is invalid', async () => {
			// Mock custom path from settings
			mockGetAgentCustomPath.mockReturnValue('/invalid/path/to/claude');

			// Mock file does not exist
			vi.mocked(fs.promises.stat).mockRejectedValue(new Error('ENOENT'));
			pathProbeResolver = () => '/usr/local/bin/claude';

			// Re-import to get fresh module
			const { detectClaude: freshDetectClaude } =
				await import('../../../cli/services/agent-spawner');

			const result = await freshDetectClaude();

			expect(result.available).toBe(true);
			expect(result.path).toBe('/usr/local/bin/claude');
			expect(result.source).toBe('path');
		});

		it('resolves PATH through the shared lookup the desktop uses, by binary name', async () => {
			mockGetAgentCustomPath.mockReturnValue(undefined);

			const { detectClaude: freshDetectClaude } =
				await import('../../../cli/services/agent-spawner');
			await freshDetectClaude();

			expect(mockCheckBinaryExists).toHaveBeenCalledTimes(1);
			expect(mockCheckBinaryExists).toHaveBeenCalledWith('claude');
			// No `which` / `where` child of the CLI's own.
			expect(mockSpawn).not.toHaveBeenCalled();
		});

		it('runs the .cmd shim the lookup resolves for an npm install on Windows (#1718)', async () => {
			// An npm install puts an extensionless sh shim first on PATH, and
			// CreateProcess cannot run it. The CLI used to take the first `where`
			// hit; the shared lookup picks the runnable .cmd beside it, as the
			// desktop does.
			Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
			mockGetAgentCustomPath.mockReturnValue(undefined);
			const shim = 'C:\\Users\\t\\AppData\\Roaming\\npm\\opencode.cmd';
			pathProbeResolver = () => shim;

			const { detectAgent: freshDetectAgent } = await import('../../../cli/services/agent-spawner');
			const result = await freshDetectAgent('opencode');

			expect(mockCheckBinaryExists).toHaveBeenCalledWith('opencode');
			expect(result).toEqual({ available: true, path: shim, source: 'path' });
		});

		it('should return unavailable when Claude is not found', async () => {
			// No custom path
			mockGetAgentCustomPath.mockReturnValue(undefined);
			pathProbeResolver = () => undefined;

			// Re-import to get fresh module
			vi.resetModules();
			const { detectClaude: freshDetectClaude } =
				await import('../../../cli/services/agent-spawner');

			const result = await freshDetectClaude();

			expect(result.available).toBe(false);
			expect(result.path).toBeUndefined();
		});

		it('should return cached result on subsequent calls', async () => {
			// First call - setup
			mockGetAgentCustomPath.mockReturnValue('/custom/path/to/claude');
			vi.mocked(fs.promises.stat).mockResolvedValue({
				isFile: () => true,
			} as fs.Stats);
			vi.mocked(fs.promises.access).mockResolvedValue(undefined);

			vi.resetModules();
			const { detectClaude: freshDetectClaude } =
				await import('../../../cli/services/agent-spawner');

			const result1 = await freshDetectClaude();
			expect(result1.available).toBe(true);

			// Clear the mock to verify caching
			vi.mocked(fs.promises.stat).mockClear();

			// Second call - should use cache
			const result2 = await freshDetectClaude();
			expect(result2.available).toBe(true);
			expect(result2.source).toBe('settings');

			// stat should not be called again (cached)
			// Note: Due to how caching works, if path is cached, isExecutable isn't rechecked
		});

		it('should reject non-file paths', async () => {
			mockGetAgentCustomPath.mockReturnValue('/path/to/directory');

			// Mock stat returning directory
			vi.mocked(fs.promises.stat).mockResolvedValue({
				isFile: () => false,
			} as fs.Stats);

			// The PATH lookup won't find it either
			pathProbeResolver = () => undefined;

			vi.resetModules();
			const { detectClaude: freshDetectClaude } =
				await import('../../../cli/services/agent-spawner');

			const result = await freshDetectClaude();

			expect(result.available).toBe(false);
		});

		it('should reject non-executable files on Unix', async () => {
			// Save original platform
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

			mockGetAgentCustomPath.mockReturnValue('/path/to/claude');

			// Mock file exists but is not executable
			vi.mocked(fs.promises.stat).mockResolvedValue({
				isFile: () => true,
			} as fs.Stats);
			vi.mocked(fs.promises.access).mockRejectedValue(new Error('EACCES'));

			// The PATH lookup won't find it either
			pathProbeResolver = () => undefined;

			vi.resetModules();
			const { detectClaude: freshDetectClaude } =
				await import('../../../cli/services/agent-spawner');

			const result = await freshDetectClaude();

			// Restore platform
			Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });

			expect(result.available).toBe(false);
		});
	});

	describe('detectAgent', () => {
		beforeEach(() => {
			vi.resetModules();
		});

		it('should detect agent with custom path from settings', async () => {
			mockGetAgentCustomPath.mockReturnValue('/custom/path/to/codex');
			vi.mocked(fs.promises.stat).mockResolvedValue({
				isFile: () => true,
			} as fs.Stats);
			vi.mocked(fs.promises.access).mockResolvedValue(undefined);

			const { detectAgent: freshDetectAgent } = await import('../../../cli/services/agent-spawner');

			const result = await freshDetectAgent('codex');
			expect(result.available).toBe(true);
			expect(result.path).toBe('/custom/path/to/codex');
			expect(result.source).toBe('settings');
		});

		it('should resolve a rotated Codex Desktop path from settings', async () => {
			const originalPlatform = process.platform;
			const originalLocalAppData = process.env.LOCALAPPDATA;
			Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
			process.env.LOCALAPPDATA = 'C:\\Users\\test\\AppData\\Local';
			const stalePath = path.win32.join(
				process.env.LOCALAPPDATA,
				'OpenAI',
				'Codex',
				'bin',
				'old-version',
				'codex.exe'
			);
			const currentPath = path.win32.join(
				process.env.LOCALAPPDATA,
				'OpenAI',
				'Codex',
				'bin',
				'current-version',
				'codex.exe'
			);
			mockGetAgentCustomPath.mockReturnValue(stalePath);
			vi.mocked(fs.promises.readdir).mockResolvedValue([
				{ name: 'current-version', isDirectory: () => true },
			] as any);
			vi.mocked(fs.promises.stat).mockImplementation(async (filePath) => {
				if (filePath === currentPath) {
					return { isFile: () => true, birthtimeMs: 200 } as fs.Stats;
				}
				throw new Error('ENOENT');
			});

			try {
				const { detectAgent: freshDetectAgent } =
					await import('../../../cli/services/agent-spawner');
				const result = await freshDetectAgent('codex');

				expect(result).toEqual({
					available: true,
					path: currentPath,
					source: 'settings',
				});
			} finally {
				if (originalLocalAppData === undefined) {
					delete process.env.LOCALAPPDATA;
				} else {
					process.env.LOCALAPPDATA = originalLocalAppData;
				}
				Object.defineProperty(process, 'platform', {
					value: originalPlatform,
					configurable: true,
				});
			}
		});

		it('should fall back to PATH detection when custom path is invalid', async () => {
			mockGetAgentCustomPath.mockReturnValue('/invalid/path');
			vi.mocked(fs.promises.stat).mockRejectedValue(new Error('ENOENT'));
			pathProbeResolver = () => '/usr/local/bin/codex';

			const { detectAgent: freshDetectAgent } = await import('../../../cli/services/agent-spawner');

			const result = await freshDetectAgent('codex');
			expect(result.available).toBe(true);
			expect(result.path).toBe('/usr/local/bin/codex');
			expect(result.source).toBe('path');
			expect(mockCheckBinaryExists).toHaveBeenCalledWith('codex');
		});

		it('should return unavailable when agent is not found', async () => {
			mockGetAgentCustomPath.mockReturnValue(undefined);
			pathProbeResolver = () => undefined;

			const { detectAgent: freshDetectAgent } = await import('../../../cli/services/agent-spawner');

			const result = await freshDetectAgent('opencode');
			expect(result.available).toBe(false);
		});

		it('should cache results across calls', async () => {
			mockGetAgentCustomPath.mockReturnValue('/custom/droid');
			vi.mocked(fs.promises.stat).mockResolvedValue({
				isFile: () => true,
			} as fs.Stats);
			vi.mocked(fs.promises.access).mockResolvedValue(undefined);

			const { detectAgent: freshDetectAgent } = await import('../../../cli/services/agent-spawner');

			const result1 = await freshDetectAgent('factory-droid');
			expect(result1.available).toBe(true);

			vi.mocked(fs.promises.stat).mockClear();

			const result2 = await freshDetectAgent('factory-droid');
			expect(result2.available).toBe(true);
			expect(result2.source).toBe('settings');
		});
	});

	describe('getAgentCommand', () => {
		it('should return default command for unknown agent', async () => {
			vi.resetModules();
			const { getAgentCommand: freshGetAgentCommand } =
				await import('../../../cli/services/agent-spawner');

			// Before detection, should return the binaryName from definitions
			const command = freshGetAgentCommand('claude-code');
			expect(command).toBeTruthy();
			expect(typeof command).toBe('string');
		});
	});

	describe('spawnAgent', () => {
		// Agent env defaults are shell-wins by design, so a value exported by the
		// developer's own shell would otherwise be what the default assertions
		// below actually measure. Tests that exercise the shell-wins path set the
		// variable themselves, inside the test body, after this has run.
		isolateAgentEnv();

		beforeEach(() => {
			mockSpawn.mockReturnValue(mockChild);
		});

		it('accepts a custom idle profile without a lifetime ceiling', async () => {
			const pending = spawnAgent('codex', '/project', 'prompt', undefined, {
				idle: { warnMs: 600_000, idleMs: 1_200_000, toolMs: 3_600_000 },
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(mockSpawn).toHaveBeenCalledOnce();
			mockStdout.emit(
				'data',
				Buffer.from(
					'{"type":"item.completed","item":{"type":"agent_message","phase":"final","text":"verified"}}\n'
				)
			);
			mockChild.emit('close', 0);
			expect(await pending).toMatchObject({ success: true, response: 'verified' });
		});

		it('keeps standalone Codex defaults alive with progress beyond six hours', async () => {
			vi.useFakeTimers();
			try {
				const pending = spawnAgent('codex', '/project', 'prompt');
				await vi.advanceTimersByTimeAsync(0);
				expect(mockSpawn).toHaveBeenCalledOnce();
				for (let n = 0; n < 74; n++) {
					mockStdout.emit(
						'data',
						Buffer.from(
							JSON.stringify({
								type: 'item.completed',
								item: { type: 'reasoning', text: `work ${n}` },
							}) + '\n'
						)
					);
					await vi.advanceTimersByTimeAsync(300_000);
				}
				expect(mockChild.kill).not.toHaveBeenCalled();
				mockStdout.emit(
					'data',
					Buffer.from(
						'{"type":"item.completed","item":{"type":"agent_message","phase":"final","text":"verified"}}\n'
					)
				);
				mockChild.emit('close', 0);
				expect(await pending).toMatchObject({ success: true, response: 'verified' });
			} finally {
				vi.useRealTimers();
			}
		});

		it.each(['claude-code', 'codex'] as const)(
			'reports the actual %s process only after launch',
			async (type) => {
				const onProcessStarted = vi.fn();
				Object.assign(mockChild, { pid: 45123 });
				try {
					const pending = spawnAgent(type, '/project', 'prompt', undefined, { onProcessStarted });
					expect(onProcessStarted).not.toHaveBeenCalled();
					await new Promise((resolve) => setTimeout(resolve, 0));
					expect(onProcessStarted).toHaveBeenCalledExactlyOnceWith(45123);
					mockChild.emit('close', 0);
					await pending;
				} finally {
					delete (mockChild as { pid?: number }).pid;
				}
			}
		);

		it.each([undefined, 'provider-session'])(
			'injects Codex MCP config beside exec config (resume=%s)',
			async (session) => {
				const proofFile = '/private/run/proof';
				const pending = spawnAgent('codex', '/project', 'post summary', session, {
					customEffort: 'high',
					customArgs: '-c model_reasoning_summary=auto',
					pluginRunProofFile: proofFile,
					mcpCliScriptPath: '/bundled/maestro-cli.js',
				});
				await new Promise((resolve) => setTimeout(resolve, 0));
				const [, args, options] = mockSpawn.mock.calls[0];
				expect(args).toContain('-c');
				expect(args.join(' ')).toContain('mcp_servers.maestro.command');
				const bridgeIndex = args.findIndex((arg: string) =>
					arg.startsWith('mcp_servers.maestro.command=')
				);
				expect(bridgeIndex).toBeGreaterThan(args.indexOf('exec'));
				expect(bridgeIndex).toBeGreaterThan(args.indexOf('model_reasoning_summary=auto'));
				expect(bridgeIndex).toBeLessThan(args.indexOf('--'));
				expect(args.join(' ')).toContain(proofFile);
				expect(args.join(' ')).not.toContain('secret-run-proof');
				expect(options.env.MAESTRO_PLUGIN_RUN_TOKEN).toBeUndefined();
				mockChild.emit('close', 1);
				await pending;
			}
		);

		it('should spawn Claude with correct arguments', async () => {
			const resultPromise = spawnAgent('claude-code', '/project/path', 'Test prompt');

			// Let the async operations start
			await new Promise((resolve) => setTimeout(resolve, 0));

			// Verify spawn was called
			expect(mockSpawn).toHaveBeenCalled();
			const [cmd, args, options] = mockSpawn.mock.calls[0];

			// Command should be 'claude' or cached path
			expect(cmd).toBeTruthy();

			// Should have base args + session-id + prompt
			expect(args).toContain('--print');
			expect(args).toContain('--verbose');
			expect(args).toContain('--output-format');
			expect(args).toContain('stream-json');
			expect(args).toContain('--dangerously-skip-permissions');
			expect(args).toContain('--session-id');
			expect(args).toContain('--');
			expect(args).toContain('Test prompt');

			// Options
			expect(options.cwd).toBe('/project/path');
			expect(options.env.PATH).toBeDefined();

			// Complete the spawn
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Success"}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;
			expect(result.success).toBe(true);
		});

		it('reports a cancelled Claude run as failed even if it closes with code zero', async () => {
			const controller = new AbortController();
			const pending = spawnAgent('claude-code', '/project', 'prompt', undefined, {
				signal: controller.signal,
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			const [, , options] = mockSpawn.mock.calls[0];
			expect(options.signal).toBeUndefined();
			mockStdout.emit(
				'data',
				Buffer.from(
					'{"type":"result","result":"late answer","session_id":"provider-late","total_cost_usd":0.08}'
				)
			);
			controller.abort();
			mockChild.emit(
				'error',
				Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
			);
			mockChild.emit('close', 0);
			expect(await pending).toMatchObject({
				success: false,
				error: 'Agent run cancelled',
				agentSessionId: 'provider-late',
				usageStats: { totalCostUsd: 0.08 },
			});
		});

		it('runs the local maestro-p TUI when the agent selected the interactive token source', async () => {
			// Honoring the token source across the board: a local Claude agent set to
			// interactive (TUI) wraps the spawn with maestro-p via process.execPath
			// (node), injecting MAESTRO_CLAUDE_BIN, instead of running `claude --print`.
			// Make maestro-p "present": getCliMaestroPBinPath() (accessSync) resolves
			// and the resolver's fileExists (existsSync) confirms the candidate. No
			// `app.asar` beside the CLI: this is the dev layout, not a packaged app.
			vi.mocked(fs.accessSync).mockReturnValue(undefined);
			vi.mocked(fs.existsSync).mockImplementation((p) => !String(p).endsWith('app.asar'));

			const resultPromise = spawnAgent('claude-code', '/project/path', 'Test prompt', undefined, {
				enableMaestroP: true,
				maestroPMode: 'interactive',
			});
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(mockSpawn).toHaveBeenCalled();
			const [cmd, args, options] = mockSpawn.mock.calls[0];

			// Command is the node/electron execPath (maestro-p is a Node script), not claude.
			expect(cmd).toBe(process.execPath);
			// maestro-p.js script is the first arg, followed by its interactive flag,
			// then the original headless batch args ending with the prompt positional.
			expect(String(args[0])).toMatch(/maestro-p\.js$/);
			expect(args).toContain('--dangerously-skip-permissions');
			expect(args).toContain('--');
			expect(args).toContain('Test prompt');
			// MAESTRO_CLAUDE_BIN points maestro-p at the real claude binary to drive.
			expect(options.env.MAESTRO_CLAUDE_BIN).toBeTruthy();

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"ok"}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);
			const result = await resultPromise;
			expect(result.success).toBe(true);
		});

		it('runs maestro-p under the packaged app binary when the CLI was started by a system node (#1770)', async () => {
			// A packaged CLI sits beside app.asar, which a plain `node` cannot read,
			// so node-pty only loads when maestro-p runs under the app binary itself.
			vi.mocked(fs.accessSync).mockReturnValue(undefined);
			vi.mocked(fs.existsSync).mockReturnValue(true);
			const original = process.resourcesPath;
			Object.defineProperty(process, 'resourcesPath', { value: undefined, configurable: true });
			try {
				const resultPromise = spawnAgent('claude-code', '/project/path', 'Test prompt', undefined, {
					enableMaestroP: true,
					maestroPMode: 'interactive',
				});
				await new Promise((resolve) => setTimeout(resolve, 0));

				const [cmd, args, options] = mockSpawn.mock.calls[0];
				const resourcesDir = path.dirname(String(args[0]));
				expect(cmd).not.toBe(process.execPath);
				expect(path.dirname(String(cmd)).startsWith(path.dirname(resourcesDir))).toBe(true);
				expect(options.env.ELECTRON_RUN_AS_NODE).toBe('1');
				expect(String(options.env.NODE_PATH).split(path.delimiter)[0]).toBe(
					path.join(resourcesDir, 'app.asar', 'node_modules')
				);

				mockStdout.emit('data', Buffer.from('{"type":"result","result":"ok"}\n'));
				await new Promise((resolve) => setTimeout(resolve, 0));
				mockChild.emit('close', 0);
				expect((await resultPromise).success).toBe(true);
			} finally {
				Object.defineProperty(process, 'resourcesPath', { value: original, configurable: true });
			}
		});

		it('stays on claude --print for the API token source (no maestro-p wrap)', async () => {
			// The inverse guard: even with maestro-p present on disk, an agent set to
			// API must NOT route through maestro-p.
			vi.mocked(fs.accessSync).mockReturnValue(undefined);
			vi.mocked(fs.existsSync).mockReturnValue(true);

			const resultPromise = spawnAgent('claude-code', '/project/path', 'Test prompt', undefined, {
				enableMaestroP: false,
			});
			await new Promise((resolve) => setTimeout(resolve, 0));

			const [cmd, args] = mockSpawn.mock.calls[0];
			expect(cmd).not.toBe(process.execPath);
			expect(String(args[0])).not.toMatch(/maestro-p\.js$/);
			expect(args).toContain('--print');

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"ok"}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);
			await resultPromise;
		});

		it('should use --resume for existing session', async () => {
			const resultPromise = spawnAgent(
				'claude-code',
				'/project/path',
				'Test prompt',
				'existing-session-id'
			);

			await new Promise((resolve) => setTimeout(resolve, 0));

			const [, args] = mockSpawn.mock.calls[0];
			expect(args).toContain('--resume');
			expect(args).toContain('existing-session-id');
			expect(args).not.toContain('--session-id');

			// Complete
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;
			expect(result.success).toBe(true);
		});

		it('should parse result from stdout', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			// Emit result JSON
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"The response text"}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(result.response).toBe('The response text');
		});

		it('should capture session_id from stdout', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			// Emit session_id and result
			mockStdout.emit('data', Buffer.from('{"session_id":"abc-123"}\n'));
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(result.agentSessionId).toBe('abc-123');
		});

		it('should parse usage statistics from modelUsage', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			// Emit usage stats
			mockStdout.emit(
				'data',
				Buffer.from(
					JSON.stringify({
						modelUsage: {
							'claude-3': {
								inputTokens: 100,
								outputTokens: 50,
								cacheReadInputTokens: 20,
								cacheCreationInputTokens: 10,
								contextWindow: 200000,
							},
						},
						total_cost_usd: 0.05,
					}) + '\n'
				)
			);
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(result.usageStats).toEqual({
				inputTokens: 100,
				outputTokens: 50,
				cacheReadInputTokens: 20,
				cacheCreationInputTokens: 10,
				totalCostUsd: 0.05,
				contextWindow: 200000,
				// Reported by the model, so flagged authoritative even though it
				// matches the fallback size (review of PR #1356).
				contextWindowResolved: true,
			});
		});

		it('should parse usage statistics from usage field', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			// Emit usage stats via 'usage' field
			mockStdout.emit(
				'data',
				Buffer.from(
					JSON.stringify({
						usage: {
							input_tokens: 200,
							output_tokens: 100,
							cache_read_input_tokens: 30,
							cache_creation_input_tokens: 15,
						},
						total_cost_usd: 0.08,
					}) + '\n'
				)
			);
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.usageStats?.inputTokens).toBe(200);
			expect(result.usageStats?.outputTokens).toBe(100);
		});

		// claude reports cost and modelUsage as the SESSION's running totals; a
		// resumed turn reports its share, using the cost-state row the transcript
		// held when it spawned.
		it('reports a resumed turn its share of the session totals', async () => {
			const realFs = await vi.importActual<typeof import('fs')>('fs');
			const realOs = await vi.importActual<typeof import('os')>('os');
			// Real filesystem I/O needs the runner's temp directory, not the suite's POSIX mock.
			const configDir = realFs.mkdtempSync(
				path.join(realFs.realpathSync(realOs.tmpdir()), 'cli-cost-')
			);
			const projectDir = path.join(configDir, 'projects', '-project');
			realFs.mkdirSync(projectDir, { recursive: true });
			realFs.writeFileSync(
				path.join(projectDir, 'sid-resume.jsonl'),
				JSON.stringify({
					type: 'cost-state',
					totalCostUSD: 0.1,
					modelUsage: { 'claude-x': { inputTokens: 10, outputTokens: 5, costUSD: 0.1 } },
				}) + '\n'
			);
			const previous = process.env.CLAUDE_CONFIG_DIR;
			process.env.CLAUDE_CONFIG_DIR = configDir;
			try {
				const resultPromise = spawnAgent('claude-code', '/project', 'prompt', 'sid-resume');
				await new Promise((resolve) => setTimeout(resolve, 0));
				mockStdout.emit(
					'data',
					Buffer.from(
						JSON.stringify({
							type: 'result',
							result: 'Done',
							session_id: 'sid-resume',
							total_cost_usd: 0.25,
							modelUsage: { 'claude-x': { inputTokens: 30, outputTokens: 12, costUSD: 0.25 } },
						}) + '\n'
					)
				);
				await new Promise((resolve) => setTimeout(resolve, 0));
				mockChild.emit('close', 0);

				const result = await resultPromise;

				expect(result.usageStats?.totalCostUsd).toBeCloseTo(0.15, 9);
				expect(result.usageStats?.inputTokens).toBe(20);
				expect(result.usageStats?.outputTokens).toBe(7);
			} finally {
				if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
				else process.env.CLAUDE_CONFIG_DIR = previous;
				realFs.rmSync(configDir, { recursive: true, force: true });
			}
		});

		it('should aggregate usage from multiple models', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			mockStdout.emit(
				'data',
				Buffer.from(
					JSON.stringify({
						modelUsage: {
							'model-a': {
								inputTokens: 100,
								outputTokens: 50,
							},
							'model-b': {
								inputTokens: 200,
								outputTokens: 100,
								contextWindow: 300000,
							},
						},
						total_cost_usd: 0.1,
					}) + '\n'
				)
			);
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.usageStats?.inputTokens).toBe(200); // MAX(100, 200)
			expect(result.usageStats?.outputTokens).toBe(100); // MAX(50, 100)
			expect(result.usageStats?.contextWindow).toBe(300000); // Larger window
		});

		it('carries the last call occupancy snapshot and resolved window onto usageStats (#1669)', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			const lines = [
				// The last main-transcript API call: its input is the real occupancy.
				{
					type: 'assistant',
					message: {
						content: [{ type: 'text', text: 'working' }],
						usage: { input_tokens: 1000, output_tokens: 20, cache_read_input_tokens: 500 },
					},
				},
				// The turn total, which is SPEND and reports a model-provided window.
				{
					type: 'result',
					result: 'Done',
					modelUsage: {
						'claude-opus': { inputTokens: 4000, outputTokens: 60, contextWindow: 1_000_000 },
					},
					total_cost_usd: 0.1,
				},
				// A trailing usage-only message with neither: it must not erase them.
				{ usage: { input_tokens: 4000, output_tokens: 60 }, total_cost_usd: 0.1 },
			];
			mockStdout.emit('data', Buffer.from(lines.map((l) => JSON.stringify(l)).join('\n') + '\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.usageStats?.inputTokens).toBe(4000);
			expect(result.usageStats?.totalCostUsd).toBe(0.1);
			expect(result.usageStats?.contextWindow).toBe(1_000_000);
			expect(result.usageStats?.contextWindowResolved).toBe(true);
			expect(result.usageStats?.absoluteUsage).toEqual({
				inputTokens: 1000,
				outputTokens: 20,
				cacheReadInputTokens: 500,
				cacheCreationInputTokens: 0,
				reasoningTokens: 0,
			});
		});

		it('should return error on non-zero exit code', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			// Emit stderr
			mockStderr.emit('data', Buffer.from('Error: Something went wrong\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 1);

			const result = await resultPromise;

			expect(result.success).toBe(false);
			expect(result.error).toContain('Something went wrong');
		});

		it('bounds failure output while preserving the stderr tail', async () => {
			const pending = spawnAgent('claude-code', '/project', 'prompt');
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockStderr.emit('data', 'x'.repeat(DEFAULT_STDERR_TAIL_LIMIT * 2));
			mockStderr.emit('data', '\nlast diagnostic');
			mockChild.emit('close', 1);

			const result = await pending;
			expect(result.success).toBe(false);
			expect(result.error?.length).toBeLessThanOrEqual(DEFAULT_STDERR_TAIL_LIMIT);
			expect(result.error).toMatch(/last diagnostic$/);
		});

		it('should return error when no result and non-zero exit', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 1);

			const result = await resultPromise;

			expect(result.success).toBe(false);
			expect(result.error).toContain('Process exited with code 1');
		});

		it('should handle spawn error', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('error', new Error('spawn ENOENT'));

			const result = await resultPromise;

			expect(result.success).toBe(false);
			expect(result.error).toContain('Failed to spawn Claude');
			expect(result.error).toContain('spawn ENOENT');
		});

		it('should close stdin immediately', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(mockStdin.end).toHaveBeenCalled();

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			mockChild.emit('close', 0);

			await resultPromise;
		});

		it('should handle partial JSON lines (buffering)', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			// Send data in chunks
			mockStdout.emit('data', Buffer.from('{"type":"result",'));
			mockStdout.emit('data', Buffer.from('"result":"Complete"}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(result.response).toBe('Complete');
		});

		it('should flush buffer on close when last line lacks trailing newline', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			// Result line without trailing newline (stays in buffer until close)
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Flushed"}'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(result.response).toBe('Flushed');
		});

		it('should flush buffer with session_id and usage on close', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			// Earlier lines with newlines are processed normally
			mockStdout.emit('data', Buffer.from('{"session_id":"sess-1"}\n'));
			// Final result without trailing newline
			mockStdout.emit(
				'data',
				Buffer.from('{"type":"result","result":"Done","total_cost_usd":0.05}')
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(result.response).toBe('Done');
			expect(result.agentSessionId).toBe('sess-1');
			expect(result.usageStats?.totalCostUsd).toBe(0.05);
		});

		it('should use assistant message text when result field is empty', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			// Assistant message with response text (as Claude Code actually emits)
			mockStdout.emit(
				'data',
				Buffer.from(
					'{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"CLI capture test OK"}]}}\n'
				)
			);
			// Result message with empty result field (matches real Claude Code behavior)
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"","total_cost_usd":0.02}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(result.response).toBe('CLI capture test OK');
		});

		it('should prefer result field over assistant text when both present', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			mockStdout.emit(
				'data',
				Buffer.from(
					'{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"partial"}]}}\n'
				)
			);
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Final answer"}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(result.response).toBe('Final answer');
		});

		it('should handle assistant message with string content', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			mockStdout.emit(
				'data',
				Buffer.from('{"type":"assistant","message":{"role":"assistant","content":"Hello world"}}\n')
			);
			mockStdout.emit('data', Buffer.from('{"type":"result","result":""}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(result.response).toBe('Hello world');
		});

		it('should separate multiple assistant messages with newlines', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			mockStdout.emit(
				'data',
				Buffer.from(
					'{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"First part."}]}}\n'
				)
			);
			mockStdout.emit(
				'data',
				Buffer.from(
					'{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Second part."}]}}\n'
				)
			);
			mockStdout.emit('data', Buffer.from('{"type":"result","result":""}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(result.response).toBe('First part.\nSecond part.');
		});

		it('should ignore non-JSON lines', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			// Mix of JSON and non-JSON
			mockStdout.emit('data', Buffer.from('Some debug output\n'));
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			mockStdout.emit('data', Buffer.from('More output\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.success).toBe(true);
			expect(result.response).toBe('Done');
		});

		it('should only capture first result', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			// Multiple results
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"First"}\n'));
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Second"}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.response).toBe('First');
		});

		it('should only capture first session_id', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			mockStdout.emit('data', Buffer.from('{"session_id":"first-id"}\n'));
			mockStdout.emit('data', Buffer.from('{"session_id":"second-id"}\n'));
			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.agentSessionId).toBe('first-id');
		});

		it('should preserve session_id and usageStats on error', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			mockStdout.emit('data', Buffer.from('{"session_id":"error-session"}\n'));
			mockStdout.emit('data', Buffer.from('{"total_cost_usd":0.01}\n'));
			mockStderr.emit('data', Buffer.from('Error!\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 1);

			const result = await resultPromise;

			expect(result.success).toBe(false);
			expect(result.agentSessionId).toBe('error-session');
			expect(result.usageStats?.totalCostUsd).toBe(0.01);
		});

		it('should handle empty lines in output', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			mockStdout.emit('data', Buffer.from('\n\n{"type":"result","result":"Done"}\n\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;

			expect(result.success).toBe(true);
		});

		it('should handle success without result field', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

			await new Promise((resolve) => setTimeout(resolve, 0));

			// No result emitted, but process exits cleanly
			mockChild.emit('close', 0);

			const result = await resultPromise;

			// Without a result, success is false even with exit code 0
			expect(result.success).toBe(false);
		});

		it('should include expanded PATH in environment', async () => {
			// Mock platform to darwin to test Unix PATH expansion
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'darwin', writable: true });

			try {
				const resultPromise = spawnAgent('claude-code', '/project', 'prompt');

				await new Promise((resolve) => setTimeout(resolve, 0));

				const [, , options] = mockSpawn.mock.calls[0];
				const pathEnv = options.env.PATH;

				// Should include common paths
				expect(pathEnv).toContain('/opt/homebrew/bin');
				expect(pathEnv).toContain('/usr/local/bin');
				expect(pathEnv).toContain('/Users/testuser/.local/bin');

				mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
				mockChild.emit('close', 0);

				await resultPromise;
			} finally {
				Object.defineProperty(process, 'platform', { value: originalPlatform, writable: true });
			}
		});

		it('should include read-only args for Claude when readOnlyMode is true', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt', undefined, {
				readOnlyMode: true,
			});

			await new Promise((resolve) => setTimeout(resolve, 0));

			const [, args] = mockSpawn.mock.calls[0];
			// Should include Claude's read-only args from centralized definitions
			expect(args).toContain('--permission-mode');
			expect(args).toContain('plan');
			// Should still have base args
			expect(args).toContain('--print');
			// Should NOT have permission bypass in read-only mode
			expect(args).not.toContain('--dangerously-skip-permissions');

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			mockChild.emit('close', 0);
			await resultPromise;
		});

		it('Codex read-only spawn includes skip-git-repo-check exactly once and omits dangerous bypass flag', async () => {
			// Spawn Codex in read-only mode and inspect the args passed to the child
			const resultPromise = spawnAgent('codex', '/project', 'prompt', undefined, {
				readOnlyMode: true,
			});

			// Let async ops schedule
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(mockSpawn).toHaveBeenCalled();
			const [, args] = mockSpawn.mock.calls[0];

			// --skip-git-repo-check should appear exactly once
			const skipCount = args.filter((a: unknown) => String(a) === '--skip-git-repo-check').length;
			expect(skipCount).toBe(1);

			// --sandbox should be present and followed immediately by 'read-only'
			const sandboxIdx = args.findIndex((a: unknown) => String(a) === '--sandbox');
			expect(sandboxIdx).toBeGreaterThanOrEqual(0);
			expect(String(args[sandboxIdx + 1])).toBe('read-only');

			// Dangerous bypass flag must NOT be present in read-only mode
			expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');

			// Complete the spawn so the promise resolves
			mockStdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', text: 'Done' }) + '\n'));
			mockChild.emit('close', 0);
			await resultPromise;
		});

		it('Hermes read-only spawn args retain quiet mode and omit yolo', () => {
			const args = resolveCliBatchModeArgs(getAgentDefinition('hermes'), true);

			expect(args).toContain('-Q');
			expect(args).not.toContain('--yolo');
		});

		it('should not include read-only args when readOnlyMode is false', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt', undefined, {
				readOnlyMode: false,
			});

			await new Promise((resolve) => setTimeout(resolve, 0));

			const [, args] = mockSpawn.mock.calls[0];
			expect(args).not.toContain('--permission-mode');
			expect(args).not.toContain('plan');
			// Should have permission bypass in normal mode
			expect(args).toContain('--dangerously-skip-permissions');

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			mockChild.emit('close', 0);
			await resultPromise;
		});

		it('should generate unique session-id for each spawn', async () => {
			// First spawn
			const promise1 = spawnAgent('claude-code', '/project', 'prompt1');
			await new Promise((resolve) => setTimeout(resolve, 0));
			const args1 = mockSpawn.mock.calls[0][1];

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			mockChild.emit('close', 0);
			await promise1;

			// Reset emitters
			mockStdout.removeAllListeners();
			mockStderr.removeAllListeners();
			(mockChild as EventEmitter).removeAllListeners();
			mockSpawn.mockClear();
			mockSpawn.mockReturnValue(mockChild);

			// Second spawn
			const promise2 = spawnAgent('claude-code', '/project', 'prompt2');
			await new Promise((resolve) => setTimeout(resolve, 0));
			const args2 = mockSpawn.mock.calls[0][1];

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			mockChild.emit('close', 0);
			await promise2;

			// Extract session IDs
			const sessionIdIndex1 = args1.indexOf('--session-id');
			const sessionIdIndex2 = args2.indexOf('--session-id');

			if (sessionIdIndex1 !== -1 && sessionIdIndex2 !== -1) {
				const id1 = args1[sessionIdIndex1 + 1];
				const id2 = args2[sessionIdIndex2 + 1];

				// UUIDs should be different
				expect(id1).not.toBe(id2);
				// Should be valid UUID format
				expect(id1).toMatch(
					/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
				);
				expect(id2).toMatch(
					/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
				);
			}
		});

		it('should set CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 for claude-code batch spawns (#861)', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
			await new Promise((resolve) => setTimeout(resolve, 0));

			const [, , options] = mockSpawn.mock.calls[0];
			expect(options.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('1');

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			mockChild.emit('close', 0);
			await resultPromise;
		});

		it('should set CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 even in read-only mode', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt', undefined, {
				readOnlyMode: true,
			});
			await new Promise((resolve) => setTimeout(resolve, 0));

			const [, , options] = mockSpawn.mock.calls[0];
			expect(options.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('1');

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			mockChild.emit('close', 0);
			await resultPromise;
		});

		it('should spawn copilot-cli with -p prompt arg and parse its result event', async () => {
			const resultPromise = spawnAgent('copilot-cli', '/project', 'Hello copilot');
			await new Promise((resolve) => setTimeout(resolve, 0));

			const [cmd, args] = mockSpawn.mock.calls[0];
			expect(cmd).toBeTruthy();

			// Copilot-CLI batch mode: copilot --allow-all --output-format json -p "prompt"
			expect(args).toContain('--allow-all');
			expect(args).toContain('--output-format');
			expect(args).toContain('json');
			expect(args).toContain('-p');
			expect(args).toContain('Hello copilot');
			// promptArgs path replaces the '--' separator
			expect(args).not.toContain('--');

			// Mirror real Copilot CLI batch-mode stdout: no session.start event;
			// the sessionId arrives only on the terminal `result` line.
			mockStdout.emit(
				'data',
				Buffer.from(
					JSON.stringify({
						type: 'assistant.message',
						data: { content: 'Final answer from copilot', toolRequests: [] },
					}) + '\n'
				)
			);
			mockStdout.emit(
				'data',
				Buffer.from(JSON.stringify({ type: 'result', sessionId: 'cop-1', exitCode: 0 }) + '\n')
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;
			expect(result.success).toBe(true);
			expect(result.response).toBe('Final answer from copilot');
			expect(result.agentSessionId).toBe('cop-1');
		});

		it.each(['claude-code', 'codex', 'opencode', 'copilot-cli'] as const)(
			'keeps %s normalized model work alive for seventy minutes',
			async (type) => {
				vi.useFakeTimers();
				try {
					const onProgress = vi.fn();
					const pending = spawnAgent(type, '/project', 'prompt', undefined, {
						timeoutMs: 21_600_000,
						idle: { warnMs: 600_000, idleMs: 1_200_000, toolMs: 3_600_000 },
						onProgress,
					});
					await vi.advanceTimersByTimeAsync(0);
					expect(mockSpawn).toHaveBeenCalledOnce();
					for (let n = 0; n < 14; n++) {
						const text = `PRIVATE_REASONING_${n}`;
						const message =
							type === 'codex'
								? { type: 'item.completed', item: { type: 'reasoning', text } }
								: type === 'claude-code'
									? {
											type: 'assistant',
											message: { content: [{ type: 'thinking', thinking: text }] },
										}
									: type === 'copilot-cli'
										? { type: 'assistant.reasoning_delta', data: { deltaContent: text } }
										: {
												type: 'step_finish',
												part: {
													id: `step-${n}`,
													reason: 'tool-calls',
													tokens: { input: 10, output: 10 },
												},
											};
						mockStdout.emit('data', Buffer.from(JSON.stringify(message) + '\n'));
						await vi.advanceTimersByTimeAsync(300_000);
					}
					expect(mockChild.kill).not.toHaveBeenCalled();
					const answer =
						type === 'claude-code'
							? { type: 'result', result: 'verified' }
							: type === 'codex'
								? {
										type: 'item.completed',
										item: { type: 'agent_message', phase: 'final', text: 'verified' },
									}
								: type === 'copilot-cli'
									? { type: 'assistant.message', data: { content: 'verified', toolRequests: [] } }
									: { type: 'text', part: { text: 'verified' } };
					mockStdout.emit('data', Buffer.from(JSON.stringify(answer) + '\n'));
					mockChild.emit('close', 0);
					expect(await pending).toMatchObject({ success: true, response: 'verified' });
					expect(
						onProgress.mock.calls.some(
							([event]) => event.type === 'activity' && event.text.includes('PRIVATE_REASONING')
						)
					).toBe(false);
				} finally {
					vi.useRealTimers();
				}
			}
		);

		it.each([
			['claude-code', 'cancel'],
			['claude-code', 'deadline'],
			['codex', 'cancel'],
			['codex', 'deadline'],
		] as const)('bounds stalled %s launch preparation by %s', async (provider, stop) => {
			vi.resetModules();
			const { spawnAgent: freshSpawnAgent } = await import('../../../cli/services/agent-spawner');
			vi.useFakeTimers();
			const controller = new AbortController();
			let finish!: () => void;
			const stalled = new Promise<void>((resolve) => {
				finish = resolve;
			});
			mockCheckBinaryExists.mockImplementationOnce(async () => {
				await stalled;
				return { exists: true, path: `/usr/local/bin/${provider}` };
			});
			const onProcessStarted = vi.fn();
			try {
				const pending = freshSpawnAgent(provider, '/project', 'prompt', undefined, {
					timeoutMs: 1_000,
					signal: controller.signal,
					onProcessStarted,
				});
				await vi.advanceTimersByTimeAsync(0);
				expect(mockCheckBinaryExists).toHaveBeenCalledOnce();
				if (stop === 'cancel') controller.abort();
				else await vi.advanceTimersByTimeAsync(1_000);
				await vi.advanceTimersByTimeAsync(0);
				expect(
					await Promise.race([
						pending,
						Promise.resolve().then(() => Promise.resolve('still waiting')),
					])
				).toMatchObject({
					success: false,
					error:
						stop === 'cancel'
							? 'Agent run cancelled'
							: 'Agent run stopped: absolute runtime ceiling exceeded',
				});
				finish();
				await vi.advanceTimersByTimeAsync(0);
				expect(mockSpawn).not.toHaveBeenCalled();
				expect(onProcessStarted).not.toHaveBeenCalled();
				expect(vi.getTimerCount()).toBe(0);
			} finally {
				controller.abort();
				finish();
				vi.useRealTimers();
			}
		});

		it('charges launch preparation to the original absolute budget', async () => {
			vi.useFakeTimers();
			try {
				mockReadAgentConfig.mockImplementationOnce(() => {
					vi.advanceTimersByTime(300);
					return {};
				});
				const pending = spawnAgent('codex', '/project', 'prompt', undefined, { timeoutMs: 1_000 });
				await vi.advanceTimersByTimeAsync(701);
				expect(mockKill).toHaveBeenCalledWith('SIGTERM');
				mockChild.emit('close', 0);
				expect(await pending).toMatchObject({
					success: false,
					error: expect.stringContaining('absolute runtime ceiling'),
				});
			} finally {
				vi.useRealTimers();
			}
		});

		it.each([undefined, 'resumed-provider-session'])(
			'bounds Codex startup despite stderr and init chatter (resume: %s)',
			async (resumeId) => {
				vi.useFakeTimers();
				try {
					const run = spawnAgent('codex', '/project', 'prompt', resumeId, {
						timeoutMs: 3_600_000,
						customArgs: '-c cli_auth_credentials_store=file',
					});
					await vi.advanceTimersByTimeAsync(0);
					expect(mockSpawn).toHaveBeenCalledOnce();
					mockStdout.emit(
						'data',
						Buffer.from(
							'noise\n{"type":"thread.started","thread_id":"waiting"}\n{"type":"turn.started"}\n' +
								'{"type":"error","message":"Reconnecting... 1/5"}\n' +
								'{"type":"event_msg","payload":{"type":"stream_error","message":"stream disconnected; retrying"}}\n'
						)
					);
					mockStderr.emit('data', Buffer.from('Reading additional input from stdin...'));
					await vi.advanceTimersByTimeAsync(CODEX_STARTUP_TIMEOUT_MS - 1);
					expect(mockChild.kill).not.toHaveBeenCalled();
					await vi.advanceTimersByTimeAsync(1);
					expect(mockChild.kill).toHaveBeenCalledWith('SIGTERM');
					mockChild.emit('close', 0);
					expect(await run).toMatchObject({
						success: false,
						outcome: 'crashed',
						agentSessionId: 'waiting',
						error: expect.stringContaining('Last observed startup phase: turn started at +0s.'),
					});
					expect(mockSpawn.mock.calls[0][1]).toContain('cli_auth_credentials_store=file');
					expect(vi.getTimerCount()).toBe(0);
				} finally {
					vi.useRealTimers();
				}
			}
		);

		it.each([
			'{"type":"item.started","item":{"id":"cmd","type":"command_execution","command":"echo ok"}}',
			'{"type":"response_item","payload":{"type":"reasoning","summary":[{"type":"summary_text","text":"Thinking"}]}}',
		])('keeps the long Codex run budget after model activity: %s', async (activity) => {
			vi.useFakeTimers();
			try {
				const pending = spawnAgent('codex', '/project', 'prompt', undefined, {
					timeoutMs: 3_600_000,
				});
				await vi.advanceTimersByTimeAsync(0);
				mockStdout.emit('data', Buffer.from(activity + '\n'));
				await vi.advanceTimersByTimeAsync(CODEX_STARTUP_TIMEOUT_MS + 60_000);
				expect(mockChild.kill).not.toHaveBeenCalled();
				mockStdout.emit(
					'data',
					Buffer.from('{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}\n')
				);
				mockChild.emit('close', 0);
				expect(await pending).toMatchObject({ success: true, response: 'Done' });
				expect(vi.getTimerCount()).toBe(0);
			} finally {
				vi.useRealTimers();
			}
		});

		it.each(['claude-code', 'codex'] as const)(
			'settles %s timeout with no close and suppresses late answers',
			async (type) => {
				vi.useFakeTimers();
				try {
					const onProgress = vi.fn();
					const pending = spawnAgent(type, '/project', 'prompt', undefined, {
						timeoutMs: 1_000,
						onProgress,
					});
					await vi.advanceTimersByTimeAsync(1);
					await vi.advanceTimersByTimeAsync(1_000);
					expect(mockChild.kill).toHaveBeenCalledWith('SIGTERM');
					mockStdout.emit(
						'data',
						Buffer.from(
							type === 'codex'
								? '{"type":"item.completed","item":{"type":"agent_message","text":"Late"}}\n'
								: '{"type":"result","result":"Late"}\n'
						)
					);
					await vi.advanceTimersByTimeAsync(10_000);
					expect(mockChild.kill).toHaveBeenLastCalledWith('SIGKILL');
					expect(await pending).toMatchObject({
						success: false,
						outcome: 'crashed',
						error: 'Agent run stopped: absolute runtime ceiling exceeded',
					});
					expect(onProgress).toHaveBeenCalledExactlyOnceWith(
						expect.objectContaining({
							type: 'activity',
							text: expect.stringContaining('absolute runtime ceiling'),
						})
					);
					expect(vi.getTimerCount()).toBe(0);
				} finally {
					vi.useRealTimers();
				}
			}
		);

		it.each(['claude-code', 'codex'] as const)(
			'retains an original-bearing %s call through forced return until a late exit',
			async (type) => {
				vi.useFakeTimers();
				let settled = false;
				const controller = new AbortController();
				const pending = spawnAgent(type, '/project', 'original-bearing prompt', undefined, {
					signal: controller.signal,
					...{ requireProcessExit: true },
				}).then((result) => {
					settled = true;
					return result;
				});
				try {
					await vi.advanceTimersByTimeAsync(0);
					expect(mockSpawn).toHaveBeenCalledOnce();
					controller.abort();
					await vi.advanceTimersByTimeAsync(10_000);
					expect(mockKill).toHaveBeenLastCalledWith('SIGKILL');
					expect(mockChild.exitCode).toBeNull();
					expect(mockChild.signalCode).toBeNull();
					expect(settled).toBe(false);
					mockChild.emit('exit', null, 'SIGKILL');
					expect(await pending).toMatchObject({ success: false });
				} finally {
					mockChild.emit('close', null, 'SIGKILL');
					await pending;
					vi.useRealTimers();
				}
			}
		);

		it('does not report a partial JSON-line answer as success after timeout or cancellation', async () => {
			const controller = new AbortController();
			const pending = spawnAgent('codex', '/project', 'prompt', undefined, {
				timeoutMs: 1_000,
				signal: controller.signal,
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			const [, , options] = mockSpawn.mock.calls[0];
			expect(options.timeout).toBeUndefined();
			expect(options.detached).toBeUndefined();
			expect(options.signal).toBeUndefined();
			mockStdout.emit(
				'data',
				Buffer.from('{"type":"thread.started","thread_id":"codex-cancelled"}')
			);
			controller.abort();
			mockChild.emit(
				'error',
				Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
			);
			mockChild.emit('close', null, 'SIGTERM');
			expect(await pending).toMatchObject({
				success: false,
				outcome: 'interrupted',
				error: 'Agent run cancelled',
				agentSessionId: 'codex-cancelled',
			});
		});

		it('should pass through --resume=<sessionId> when resuming a copilot-cli session', async () => {
			const resultPromise = spawnAgent('copilot-cli', '/project', 'follow-up', 'cop-resume-1');
			await new Promise((resolve) => setTimeout(resolve, 0));

			const [, args] = mockSpawn.mock.calls[0];
			// resumeArgs in the agent definition emits `--resume=<id>` as a single token.
			expect(args).toContain('--resume=cop-resume-1');

			mockStdout.emit(
				'data',
				Buffer.from(
					JSON.stringify({
						type: 'assistant.message',
						data: { content: 'still remembers', toolRequests: [] },
					}) + '\n'
				)
			);
			mockStdout.emit(
				'data',
				Buffer.from(
					JSON.stringify({ type: 'result', sessionId: 'cop-resume-1', exitCode: 0 }) + '\n'
				)
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;
			expect(result.success).toBe(true);
			// The resumed session id must round-trip through agentSessionId so the
			// caller can persist it and keep the chain going.
			expect(result.agentSessionId).toBe('cop-resume-1');
		});

		it('should spawn grok headless with a private ACP prompt file and accumulate text deltas', async () => {
			vi.spyOn(fs, 'openSync').mockReturnValue(73);
			vi.spyOn(fs, 'fstatSync').mockReturnValue({ dev: 1, ino: 73 } as fs.Stats);
			vi.spyOn(fs, 'lstatSync').mockReturnValue({ dev: 1, ino: 73 } as fs.Stats);
			vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {});
			vi.spyOn(fs, 'closeSync').mockImplementation(() => {});
			vi.mocked(fs.writeFileSync).mockImplementation(() => {});
			const resultPromise = spawnAgent('grok', '/project', 'Hello grok');
			await waitForSpawnCall();

			const { command, args, options } = spawnCall();
			expect(command).toBe('/usr/local/bin/grok');
			expect(options).toMatchObject({ cwd: '/project', shell: false });

			// The canonical file transport keeps ACP content out of argv and stdin.
			expect(args).toContain('--always-approve');
			expect(args[args.indexOf('--output-format') + 1]).toBe('streaming-json');
			expect(args.filter((arg) => arg === '--prompt-file')).toHaveLength(1);
			const file = args[args.indexOf('--prompt-file') + 1];
			expect(fs.openSync).toHaveBeenCalledExactlyOnceWith(file, 'wx', 0o600);
			expect(fs.writeFileSync).toHaveBeenCalledExactlyOnceWith(
				73,
				JSON.stringify({ type: 'acp', content: [{ type: 'text', text: 'Hello grok' }] }),
				'utf8'
			);
			expect(fs.unlinkSync).not.toHaveBeenCalled();
			expect(fs.closeSync).not.toHaveBeenCalled();
			expect(args).not.toContain('-p');
			expect(args.join(' ')).not.toContain('Hello grok');
			expect(mockStdin.write).not.toHaveBeenCalled();
			expect(args).not.toContain('--');
			// --permission-mode belongs to read-only mode only; grok's clap errors
			// with "cannot be used multiple times" if the flag ever repeats.
			expect(args).not.toContain('--permission-mode');

			// Mirror real grok streaming-json stdout: the answer arrives only as
			// token-sized text deltas, thought deltas are reasoning (excluded from
			// the response), and the terminal `end` event carries the sole
			// sessionId but no text.
			mockStdout.emit(
				'data',
				Buffer.from('{"type":"thought","data":"thinking..."}\n{"type":"text","data":"REA"}\n')
			);
			mockStdout.emit(
				'data',
				Buffer.from(
					'{"type":"text","data":"DY"}\n' +
						JSON.stringify({
							type: 'end',
							stopReason: 'EndTurn',
							sessionId: 'grok-sess-1',
							requestId: 'req-1',
						}) +
						'\n'
				)
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;
			expect(result.success).toBe(true);
			expect(result.response).toBe('READY');
			expect(result.agentSessionId).toBe('grok-sess-1');
			expect(fs.unlinkSync).toHaveBeenCalledExactlyOnceWith(file);
			expect(fs.closeSync).toHaveBeenCalledExactlyOnceWith(73);
		});

		it('should run grok read-only with a single --permission-mode plan and no approve flag', async () => {
			const resultPromise = spawnAgent('grok', '/project', 'look around', undefined, {
				readOnlyMode: true,
			});
			await new Promise((resolve) => setTimeout(resolve, 0));

			const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
			// grok hard-errors on a repeated --permission-mode ("the argument
			// '--permission-mode <MODE>' cannot be used multiple times"), so
			// read-only must strip the batch approve flag and leave exactly one.
			expect(args.filter((a) => a === '--permission-mode')).toHaveLength(1);
			expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan');
			expect(args).not.toContain('--always-approve');
			expect(args).not.toContain('bypassPermissions');

			mockStdout.emit(
				'data',
				Buffer.from(
					'{"type":"text","data":"ok"}\n{"type":"end","stopReason":"EndTurn","sessionId":"grok-sess-2"}\n'
				)
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;
			expect(result.success).toBe(true);
			expect(result.response).toBe('ok');
		});

		it('should resume a grok session via --resume <sessionId> and round-trip the id', async () => {
			const resultPromise = spawnAgent('grok', '/project', 'follow-up', 'grok-resume-1');
			await new Promise((resolve) => setTimeout(resolve, 0));

			const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
			const resumeIdx = args.indexOf('--resume');
			expect(resumeIdx).toBeGreaterThanOrEqual(0);
			expect(args[resumeIdx + 1]).toBe('grok-resume-1');

			mockStdout.emit(
				'data',
				Buffer.from(
					'{"type":"text","data":"still remembers"}\n{"type":"end","stopReason":"EndTurn","sessionId":"grok-resume-1"}\n'
				)
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 0);

			const result = await resultPromise;
			expect(result.success).toBe(true);
			// The resumed session id must round-trip through agentSessionId so the
			// caller can persist it and keep the chain going.
			expect(result.agentSessionId).toBe('grok-resume-1');
		});

		it('should surface a grok stream error event as a failed result', async () => {
			const resultPromise = spawnAgent('grok', '/project', 'trigger an error');
			await new Promise((resolve) => setTimeout(resolve, 0));

			// grok emits {"type":"error","message":...} on stdout, duplicates it on
			// stderr as `Error: <message>`, and exits 1.
			mockStdout.emit(
				'data',
				Buffer.from('{"type":"error","message":"This model does not support that"}\n')
			);
			mockStderr.emit('data', Buffer.from('Error: This model does not support that\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 1);

			const result = await resultPromise;
			expect(result.success).toBe(false);
			expect(result.error).toBe('This model does not support that');
		});

		it('should soft-succeed when Grok streams a full answer then exits non-zero without a structured error', async () => {
			// Mirrors wizard recovery: --max-turns (or similar) can exit 1 after
			// a complete text+end stream with no {"type":"error"} event.
			const resultPromise = spawnAgent('grok', '/project', 'brief task');
			await new Promise((resolve) => setTimeout(resolve, 0));

			mockStdout.emit(
				'data',
				Buffer.from(
					'{"type":"text","data":"all done"}\n{"type":"end","stopReason":"EndTurn","sessionId":"sess-soft"}\n'
				)
			);
			mockStderr.emit('data', Buffer.from('max turns reached\n'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockChild.emit('close', 1);

			const result = await resultPromise;
			expect(result.success).toBe(true);
			expect(result.response).toBe('all done');
			expect(result.agentSessionId).toBe('sess-soft');
		});

		it('should let a pre-set CLAUDE_CODE_DISABLE_BACKGROUND_TASKS from shell env win', async () => {
			// `isolateAgentEnv` restores the real value after the test.
			process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '0';

			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
			await new Promise((resolve) => setTimeout(resolve, 0));

			const [, , options] = mockSpawn.mock.calls[0];
			expect(options.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('0');

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			mockChild.emit('close', 0);
			await resultPromise;
		});
	});

	describe('turn contract (shared resolveTurnOutcome)', () => {
		const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

		// A local spawn first resolves the agent binary (`resolveLocalAgentCommand`).
		// Resolve it through a configured custom path, so these tests describe the
		// same command whether or not an earlier test warmed the module-level cache.
		beforeEach(() => {
			mockGetAgentCustomPath.mockReturnValue('/custom/path/to/agent');
			vi.mocked(fs.promises.stat).mockResolvedValue({ isFile: () => true } as fs.Stats);
			vi.mocked(fs.promises.access).mockResolvedValue(undefined);
			mockSpawn.mockReturnValue(mockChild);
		});

		const claudeResult = (text: string) =>
			`{"type":"system","subtype":"init","session_id":"sess-t"}\n` +
			`{"type":"assistant","message":{"content":[{"type":"text","text":"${text}"}]}}\n` +
			`{"type":"result","result":"${text}","session_id":"sess-t"}\n`;

		it('does not spawn anything when the signal is already aborted', async () => {
			const controller = new AbortController();
			controller.abort();

			const result = await spawnAgent('claude-code', '/project', 'prompt', undefined, {
				signal: controller.signal,
			});

			expect(result).toMatchObject({ success: false, outcome: 'interrupted' });
			expect(mockSpawn).not.toHaveBeenCalled();
		});

		it('reports an aborted Claude turn as interrupted, keeping what it captured', async () => {
			const controller = new AbortController();
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt', undefined, {
				signal: controller.signal,
			});
			await tick();

			mockStdout.emit('data', Buffer.from(claudeResult('partial answer')));
			controller.abort();
			expect(mockKill).toHaveBeenCalledWith('SIGTERM');
			mockChild.emit('close', null, 'SIGTERM');

			const result = await resultPromise;
			expect(result).toMatchObject({
				success: false,
				outcome: 'interrupted',
				agentSessionId: 'sess-t',
			});
		});

		it('reports an aborted JSON-line turn as interrupted even when stderr looks like an error', async () => {
			const controller = new AbortController();
			const resultPromise = spawnAgent('codex', '/project', 'prompt', undefined, {
				signal: controller.signal,
			});
			await tick();

			controller.abort();
			mockStderr.emit('data', Buffer.from('Error: something the stop triggered\n'));
			mockChild.emit('close', 143, null);

			expect(await resultPromise).toMatchObject({ success: false, outcome: 'interrupted' });
		});

		it('escalates to SIGKILL when the agent ignores SIGTERM, and stops the timer once it exits', async () => {
			vi.useFakeTimers();
			try {
				const controller = new AbortController();
				const resultPromise = spawnAgent('claude-code', '/project', 'prompt', undefined, {
					signal: controller.signal,
				});
				await vi.advanceTimersByTimeAsync(0);

				controller.abort();
				expect(mockKill).toHaveBeenCalledTimes(1);
				await vi.advanceTimersByTimeAsync(5000);
				expect(mockKill).toHaveBeenLastCalledWith('SIGKILL');

				mockChild.emit('close', null, 'SIGKILL');
				expect((await resultPromise).outcome).toBe('interrupted');

				mockKill.mockClear();
				await vi.advanceTimersByTimeAsync(10000);
				expect(mockKill).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});

		it('never signals the child when the turn finishes before an abort', async () => {
			const controller = new AbortController();
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt', undefined, {
				signal: controller.signal,
			});
			await tick();

			mockStdout.emit('data', Buffer.from(claudeResult('done')));
			mockChild.emit('close', 0, null);
			expect((await resultPromise).outcome).toBe('completed');

			controller.abort();
			expect(mockKill).not.toHaveBeenCalled();
		});

		it('reports a signal-killed Claude turn with nothing captured as a crash, not an interrupt', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
			await tick();

			mockChild.emit('close', null, 'SIGKILL');

			const result = await resultPromise;
			expect(result).toMatchObject({ success: false, outcome: 'crashed' });
			expect(result.error).toContain('SIGKILL');
		});

		it('keeps failing a Claude turn that exits non-zero, even with text streamed (the old strict rule)', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
			await tick();

			mockStdout.emit('data', Buffer.from(claudeResult('the answer')));
			mockStderr.emit('data', Buffer.from('npm warn deprecated some-package@1.0.0\n'));
			mockChild.emit('close', 1, null);

			expect(await resultPromise).toMatchObject({ success: false, outcome: 'crashed' });
		});

		it('never reports a Claude turn killed by an unrequested signal as a success, even with partial text', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
			await tick();

			// Assistant text arrived, but no result event: the process was killed mid-turn.
			mockStdout.emit(
				'data',
				Buffer.from(
					'{"type":"assistant","message":{"content":[{"type":"text","text":"half an answ"}]}}\n'
				)
			);
			mockChild.emit('close', null, 'SIGKILL');

			const result = await resultPromise;
			expect(result).toMatchObject({ success: false, outcome: 'crashed' });
			expect(result.error).toContain('SIGKILL');
		});

		it('fails a clean Claude exit whose result event is empty and produced no assistant text', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
			await tick();

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"","session_id":"s"}\n'));
			mockChild.emit('close', 0, null);

			expect(await resultPromise).toMatchObject({ success: false, outcome: 'crashed' });
		});

		it('keeps a generic-path answer produced before a bare bad exit (Grok with --max-turns)', async () => {
			const resultPromise = spawnAgent('grok', '/project', 'brief task');
			await tick();

			mockStdout.emit(
				'data',
				Buffer.from(
					'{"type":"text","data":"The service hit a rate limit, so I added retries."}\n' +
						'{"type":"end","stopReason":"EndTurn","sessionId":"sess-g"}\n'
				)
			);
			mockStderr.emit('data', Buffer.from('max turns reached\n'));
			mockChild.emit('close', 1, null);

			// The answer merely MENTIONS a rate limit; it must not become a crash.
			expect(await resultPromise).toMatchObject({
				success: true,
				outcome: 'completed-with-warning',
			});
		});

		it('fails a Claude turn whose stderr carries a specific classified error, answer or not', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
			await tick();

			mockStdout.emit('data', Buffer.from(claudeResult('the answer')));
			mockStderr.emit('data', Buffer.from('Invalid API key - Please run /login\n'));
			mockChild.emit('close', 1, null);

			expect(await resultPromise).toMatchObject({ success: false, outcome: 'crashed' });
		});

		it('still fails a clean Claude exit that captured nothing', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
			await tick();

			mockChild.emit('close', 0, null);

			expect(await resultPromise).toMatchObject({ success: false, outcome: 'crashed' });
		});

		it('reports a failure to start as crashed', async () => {
			const resultPromise = spawnAgent('codex', '/project', 'prompt');
			await tick();

			mockChild.emit('error', new Error('spawn codex ENOENT'));

			expect(await resultPromise).toMatchObject({
				success: false,
				outcome: 'crashed',
				error: expect.stringContaining('ENOENT'),
			});
		});

		it('reports an unresolved SSH remote as crashed before anything is spawned', async () => {
			const result = await spawnAgent('codex', '/project', 'prompt', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'gone' },
			});

			expect(result).toMatchObject({ success: false, outcome: 'crashed' });
			expect(result.error).toContain('"gone" no longer exists');
			expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
			expect(mockSpawn).not.toHaveBeenCalled();
		});

		it('does not overcount Codex usage, which reports a running session total on every event', async () => {
			const resultPromise = spawnAgent('codex', '/project', 'prompt');
			await tick();

			const tokenCount = (input: number, output: number) =>
				JSON.stringify({
					type: 'event_msg',
					payload: {
						type: 'token_count',
						info: { total_token_usage: { input_tokens: input, output_tokens: output } },
					},
				}) + '\n';
			// Running totals 100 -> 200 -> 300. Summing them (the old behavior) gives 600.
			mockStdout.emit(
				'data',
				Buffer.from(tokenCount(100, 10) + tokenCount(200, 20) + tokenCount(300, 30))
			);
			mockStdout.emit(
				'data',
				Buffer.from(
					JSON.stringify({
						type: 'response_item',
						payload: {
							type: 'message',
							role: 'assistant',
							content: [{ type: 'output_text', text: 'ok' }],
						},
					}) + '\n'
				)
			);
			mockChild.emit('close', 0, null);

			const result = await resultPromise;
			expect(result.usageStats?.inputTokens).toBe(300);
			expect(result.usageStats?.outputTokens).toBe(30);
		});

		it('carries Codex occupancy and the reported window onto usageStats (#1669)', async () => {
			const resultPromise = spawnAgent('codex', '/project', 'prompt');
			await tick();

			const tokenCount = (input: number, output: number) =>
				JSON.stringify({
					type: 'event_msg',
					payload: {
						type: 'token_count',
						info: {
							total_token_usage: { input_tokens: input, output_tokens: output },
							model_context_window: 272_000,
						},
					},
				}) + '\n';
			mockStdout.emit('data', Buffer.from(tokenCount(100, 10) + tokenCount(300, 30)));
			mockStdout.emit(
				'data',
				Buffer.from(
					JSON.stringify({
						type: 'response_item',
						payload: {
							type: 'message',
							role: 'assistant',
							content: [{ type: 'output_text', text: 'ok' }],
						},
					}) + '\n'
				)
			);
			mockChild.emit('close', 0, null);

			const result = await resultPromise;
			// Totals are still delta-normalized...
			expect(result.usageStats?.inputTokens).toBe(300);
			expect(result.usageStats?.outputTokens).toBe(30);
			// ...and the running total the accumulator computed survives as occupancy.
			expect(result.usageStats?.absoluteUsage).toEqual({
				inputTokens: 300,
				outputTokens: 30,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				reasoningTokens: 0,
			});
			expect(result.usageStats?.contextWindow).toBe(272_000);
			expect(result.usageStats?.contextWindowResolved).toBe(true);
		});

		it('sums Copilot per-turn output tokens, which are deltas rather than a running total', async () => {
			// copilot-cli sets `usesCombinedContextWindow`, which is about how the
			// context gauge adds input and output, NOT about how usage arrives. Its
			// parser emits each turn's `outputTokens` as a delta, so routing them
			// through the accumulator would read this rising sequence as a running
			// total and keep only the differences: 50 + 10 + 15 = 75 instead of 185.
			const resultPromise = spawnAgent('copilot-cli', '/project', 'prompt');
			await tick();

			const turn = (outputTokens: number) =>
				JSON.stringify({
					type: 'assistant.message',
					data: { content: 'part', toolRequests: [], outputTokens },
				}) + '\n';

			mockStdout.emit('data', Buffer.from(turn(50) + turn(60) + turn(75)));
			mockStdout.emit(
				'data',
				Buffer.from(JSON.stringify({ type: 'result', sessionId: 'cop-1', exitCode: 0 }) + '\n')
			);
			await tick();
			mockChild.emit('close', 0);

			const result = await resultPromise;
			expect(result.usageStats?.outputTokens).toBe(185);
		});

		it('drops a stuck line buffer, says so, and keeps framing the lines after it', async () => {
			const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
			try {
				const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
				await tick();

				// A provider that never terminates a line would otherwise grow this
				// buffer for the life of the process.
				mockStdout.emit('data', 'x'.repeat(1024 * 1024 + 1));
				mockStdout.emit('data', claudeResult('after the drop'));
				mockChild.emit('close', 0, null);

				expect(await resultPromise).toMatchObject({
					success: true,
					response: 'after the drop',
				});
				expect(warn).toHaveBeenCalledWith(expect.stringContaining('Dropped'));
			} finally {
				warn.mockRestore();
			}
		});

		it('decodes on the stream, so a multibyte character split across reads survives', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
			await tick();

			// The spawner must ask the stream to decode. Without this it decoded
			// each Buffer on its own, and a character straddling two reads became
			// replacement characters on both sides.
			expect(mockStdout.setEncoding).toHaveBeenCalledWith('utf8');
			expect(mockStderr.setEncoding).toHaveBeenCalledWith('utf8');

			// What follows demonstrates the case rather than reproducing it: an
			// EventEmitter fake cannot decode, so the split is done here with the
			// same StringDecoder a real stream uses. The assertions above are what
			// would actually catch a regression. A byte-level split belongs with
			// the other hostile scenarios in the turn recordings, whose fixtures
			// are string chunks today - see the plan doc's deferred list.
			const whole = claudeResult('décor 🎼');
			const bytes = Buffer.from(whole, 'utf8');
			const decoder = new StringDecoder('utf8');
			const cut = bytes.indexOf(Buffer.from('🎼', 'utf8')) + 2;
			mockStdout.emit('data', decoder.write(bytes.subarray(0, cut)));
			mockStdout.emit('data', decoder.write(bytes.subarray(cut)));
			mockChild.emit('close', 0, null);

			expect(await resultPromise).toMatchObject({ response: 'décor 🎼' });
		});

		it('reassembles a JSON line split across chunks', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
			await tick();

			const whole = claudeResult('chunked answer');
			const cut = Math.floor(whole.length / 2);
			mockStdout.emit('data', Buffer.from(whole.slice(0, cut)));
			mockStdout.emit('data', Buffer.from(whole.slice(cut)));
			mockChild.emit('close', 0, null);

			expect(await resultPromise).toMatchObject({
				success: true,
				outcome: 'completed',
				response: 'chunked answer',
			});
		});
	});

	describe('PATH expansion (via spawnAgent)', () => {
		let originalPlatform: string;

		beforeEach(() => {
			originalPlatform = process.platform;
			mockSpawn.mockReturnValue(mockChild);
			// Mock platform to darwin for Unix path testing
			Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
		});

		afterEach(() => {
			// Restore original platform
			Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
		});

		it('should include homebrew paths', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
			await new Promise((resolve) => setTimeout(resolve, 0));

			const pathEnv = mockSpawn.mock.calls[0][2].env.PATH;
			expect(pathEnv).toContain('/opt/homebrew/bin');
			expect(pathEnv).toContain('/opt/homebrew/sbin');

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			mockChild.emit('close', 0);
			await resultPromise;
		});

		it('should include user home paths', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
			await new Promise((resolve) => setTimeout(resolve, 0));

			const pathEnv = mockSpawn.mock.calls[0][2].env.PATH;
			expect(pathEnv).toContain('/Users/testuser/.local/bin');
			expect(pathEnv).toContain('/Users/testuser/.npm-global/bin');
			expect(pathEnv).toContain('/Users/testuser/bin');
			expect(pathEnv).toContain('/Users/testuser/.claude/local');

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			mockChild.emit('close', 0);
			await resultPromise;
		});

		it('should include system paths', async () => {
			const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
			await new Promise((resolve) => setTimeout(resolve, 0));

			const pathEnv = mockSpawn.mock.calls[0][2].env.PATH;
			expect(pathEnv).toContain('/usr/bin');
			expect(pathEnv).toContain('/bin');
			expect(pathEnv).toContain('/usr/sbin');
			expect(pathEnv).toContain('/sbin');
			expect(pathEnv).toContain('/usr/local/bin');
			expect(pathEnv).toContain('/usr/local/sbin');

			mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
			mockChild.emit('close', 0);
			await resultPromise;
		});

		it('should not duplicate existing paths', async () => {
			// Mock platform to darwin to test Unix PATH expansion
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });

			try {
				// Set PATH to include a path that would be added
				const originalPath = process.env.PATH;
				const delimiter = process.platform === 'win32' ? ';' : ':';
				process.env.PATH = `/opt/homebrew/bin${delimiter}/usr/bin`;

				mockSpawn.mockReturnValue(mockChild);
				const resultPromise = spawnAgent('claude-code', '/project', 'prompt');
				await new Promise((resolve) => setTimeout(resolve, 0));

				const pathEnv = mockSpawn.mock.calls[0][2].env.PATH;

				// Count occurrences of /opt/homebrew/bin
				const parts = pathEnv.split(path.delimiter);
				const homebrewCount = parts.filter((p: string) => p === '/opt/homebrew/bin').length;

				// Should only appear once
				expect(homebrewCount).toBe(1);

				// Restore
				process.env.PATH = originalPath;

				mockStdout.emit('data', Buffer.from('{"type":"result","result":"Done"}\n'));
				mockChild.emit('close', 0);
				await resultPromise;
			} finally {
				Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
			}
		});
	});

	describe('platform-specific behavior', () => {
		// Whether `where` or `which` runs is the shared lookup's choice now, and
		// path-prober.test.ts covers it. What the CLI owns is handing every
		// platform's PATH lookup to that one function.
		it.each(['win32', 'darwin', 'linux'])(
			'hands the PATH lookup to the shared lookup on %s',
			async (platform) => {
				Object.defineProperty(process, 'platform', { value: platform, configurable: true });
				mockGetAgentCustomPath.mockReturnValue(undefined);
				pathProbeResolver = () => undefined;

				vi.resetModules();
				const { detectClaude: freshDetectClaude } =
					await import('../../../cli/services/agent-spawner');
				const result = await freshDetectClaude();

				expect(mockCheckBinaryExists).toHaveBeenCalledWith('claude');
				expect(mockSpawn).not.toHaveBeenCalled();
				expect(result.available).toBe(false);
			}
		);

		it('should skip X_OK check on Windows', async () => {
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

			mockGetAgentCustomPath.mockReturnValue('C:\\Program Files\\claude\\claude.exe');
			vi.mocked(fs.promises.stat).mockResolvedValue({
				isFile: () => true,
			} as fs.Stats);
			// Don't mock access - it shouldn't be called on Windows

			vi.resetModules();
			const { detectClaude: freshDetectClaude } =
				await import('../../../cli/services/agent-spawner');

			const result = await freshDetectClaude();

			// On Windows, just checking if it's a file is enough
			expect(result.available).toBe(true);
			expect(fs.promises.access).not.toHaveBeenCalled();

			Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
		});
	});

	// ========================================================================
	// Config override + SSH remote tests
	// ========================================================================
	//
	// These tests cover the CLI's agent-config override path
	// (applyAgentConfigOverrides) and the SSH remote wrapper integration.
	//
	// The spawn flow is driven by fake events on mockChild so we can assert
	// on the *inputs* to spawn() (command, args, env) without running anything.
	// runSpawn() schedules a "close" event on the next tick so the promise
	// resolves; tests call it before awaiting the spawnAgent promise.

	/** Yield to the microtask queue so spawn() runs and event listeners attach. */
	const yieldTick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

	/**
	 * Wait until mockSpawn has been called at least `minCalls` times, or until
	 * the per-poll attempts run out. First-run dynamic imports (ssh-spawn-wrapper)
	 * can take several ticks, so we poll rather than assume spawn fires quickly.
	 */
	async function waitForSpawnCall(minCalls = 1, attempts = 50): Promise<void> {
		for (let i = 0; i < attempts; i++) {
			if (mockSpawn.mock.calls.length >= minCalls) return;
			await yieldTick();
		}
	}

	/**
	 * Drive a spawnAgent promise to resolution. Waits for spawn to be called
	 * (guarantees listeners are attached), emits stdout data, then emits a
	 * close event. Returns the agent result.
	 */
	async function driveSpawnToCompletion(
		resultPromise: Promise<AgentResult>,
		code = 0,
		output = ''
	): Promise<AgentResult> {
		// Race the spawn call against a soft timeout so tests that legitimately
		// never call spawn (e.g., SSH hard-fail path) still resolve quickly via
		// the promise they're awaiting rather than hanging here.
		await Promise.race([waitForSpawnCall(), resultPromise.then(() => {})]);
		if (mockSpawn.mock.calls.length > 0) {
			if (output) mockStdout.emit('data', Buffer.from(output));
			await yieldTick();
			(mockChild as EventEmitter).emit('close', code);
		}
		return resultPromise;
	}

	/** Grab the (command, args, options) triple passed to spawn(). */
	function spawnCall(): { command: string; args: string[]; options: { env: NodeJS.ProcessEnv } } {
		expect(mockSpawn).toHaveBeenCalled();
		const [command, args, options] = mockSpawn.mock.calls[0] as [
			string,
			string[],
			{ env: NodeJS.ProcessEnv },
		];
		return { command, args, options };
	}

	const CLAUDE_OK = () => JSON.stringify({ type: 'result', result: 'ok' }) + '\n';
	const CODEX_INIT = () => JSON.stringify({ type: 'task_started' }) + '\n';

	describe('spawnAgent: local config overrides', () => {
		// Same reason as the `spawnAgent` suite above: this one asserts what an
		// agent's `defaultEnvVars` produce, which the ambient shell can override.
		isolateAgentEnv();

		beforeEach(() => {
			mockSpawn.mockReturnValue(mockChild);
		});

		it('appends session customArgs to Claude spawn', async () => {
			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				customArgs: '--verbose-extra --flag',
			});
			const result = await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			expect(result.success).toBe(true);
			const { args } = spawnCall();
			expect(args).toContain('--verbose-extra');
			expect(args).toContain('--flag');
		});

		it('shell-quote-parses session customArgs (preserves spaces inside quotes)', async () => {
			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				customArgs: '--foo "has spaces" --bar',
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const { args } = spawnCall();
			expect(args).toContain('--foo');
			expect(args).toContain('has spaces');
			expect(args).toContain('--bar');
		});

		it('reads customArgs from agent-level config when session customArgs is not set', async () => {
			mockReadAgentConfig.mockReturnValue({ customArgs: '--from-agent-config' });

			const p = spawnAgent('claude-code', '/p', 'hi');
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const { args } = spawnCall();
			expect(args).toContain('--from-agent-config');
		});

		it('session customArgs overrides agent-level customArgs', async () => {
			mockReadAgentConfig.mockReturnValue({ customArgs: '--agent-level' });

			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				customArgs: '--session-level',
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const { args } = spawnCall();
			expect(args).toContain('--session-level');
			expect(args).not.toContain('--agent-level');
		});

		it.each(['claude-code', 'codex'] as const)(
			'uses desktop blank-unset and path expansion for a live %s environment',
			async (toolType) => {
				vi.stubEnv('MAESTRO_TEST_BLANK', 'inherited');
				try {
					const p = spawnAgent(toolType, '/p', 'hi', undefined, {
						globalEnvVars: {
							MAESTRO_TEST_BLANK: '  ',
							CLAUDE_CONFIG_DIR: '',
							MAESTRO_TEST_PATH: '~/relay-fixture',
							MAESTRO_TEST_CANCEL: 'global',
							MAESTRO_TEST_RESTORE: '',
							'': 'unfinished row',
						},
						customEnvVars: { MAESTRO_TEST_CANCEL: '', MAESTRO_TEST_RESTORE: 'session' },
					});
					await driveSpawnToCompletion(
						p,
						0,
						toolType === 'claude-code' ? CLAUDE_OK() : CODEX_INIT()
					);
					const {
						options: { env },
					} = spawnCall();
					expect(env.MAESTRO_TEST_BLANK).toBeUndefined();
					expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
					expect(env.MAESTRO_TEST_CANCEL).toBeUndefined();
					expect(env.MAESTRO_TEST_RESTORE).toBe('session');
					expect(env.MAESTRO_TEST_PATH).toBe(path.join(os.homedir(), 'relay-fixture'));
					expect(env['']).toBeUndefined();
				} finally {
					vi.unstubAllEnvs();
				}
			}
		);

		it('retains standalone CLI explicit blank values without live desktop settings', async () => {
			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				customEnvVars: { MAESTRO_TEST_STANDALONE: '' },
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());
			expect(spawnCall().options.env.MAESTRO_TEST_STANDALONE).toBe('');
		});

		it('uses live desktop config and command with global env below session env', async () => {
			mockReadAgentConfig.mockReturnValue({ customArgs: '--wrong-disk-config' });
			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				agentConfigValues: { customArgs: '--live-desktop-config' },
				agentCommand: '/desktop/claude',
				globalEnvVars: { MAESTRO_TEST_GLOBAL: 'global', MAESTRO_TEST_LAYER: 'global' },
				customEnvVars: { MAESTRO_TEST_LAYER: 'session' },
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());
			const {
				args,
				options: { env },
			} = spawnCall();
			expect(args).toContain('--live-desktop-config');
			expect(args).not.toContain('--wrong-disk-config');
			expect(mockSpawn.mock.calls[0][0]).toBe('/desktop/claude');
			expect(env.MAESTRO_TEST_GLOBAL).toBe('global');
			expect(env.MAESTRO_TEST_LAYER).toBe('session');
		});

		it('applies session customEnvVars to local spawn env (wins over shell env)', async () => {
			const prev = process.env.MAESTRO_TEST_ENV;
			process.env.MAESTRO_TEST_ENV = 'from-shell';

			try {
				const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
					customEnvVars: { MAESTRO_TEST_ENV: 'from-session' },
				});
				await driveSpawnToCompletion(p, 0, CLAUDE_OK());

				const { options } = spawnCall();
				expect(options.env.MAESTRO_TEST_ENV).toBe('from-session');
			} finally {
				if (prev === undefined) delete process.env.MAESTRO_TEST_ENV;
				else process.env.MAESTRO_TEST_ENV = prev;
			}
		});

		it('delivers a declared secret from a credentials file to that agent only', async () => {
			const actualFs = await vi.importActual<typeof import('fs')>('fs');
			// os.tmpdir() is mocked for this suite; create the folder through the real module.
			const actualOs = await vi.importActual<typeof import('os')>('os');
			const credentials = actualFs.mkdtempSync(path.join(actualOs.tmpdir(), 'cli-secret-'));
			const secretFile = path.join(credentials, 'MAESTRO_TEST_DEPLOY_TOKEN');
			actualFs.writeFileSync(secretFile, 'sentinel-cli-91f2\n');
			// fs.readFileSync is mocked for this suite; serve the real secret file.
			const readMock = vi.mocked(fs.readFileSync);
			const fallback = readMock.getMockImplementation();
			readMock.mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) =>
				file === secretFile
					? actualFs.readFileSync(file, 'utf8')
					: (fallback?.(file, ...(rest as [])) ?? undefined)) as typeof fs.readFileSync);
			const prevCredentials = process.env.CREDENTIALS_DIRECTORY;
			process.env.CREDENTIALS_DIRECTORY = credentials;
			const stderr = vi.spyOn(console, 'error');

			try {
				const declared = spawnAgent('claude-code', '/p', 'hi', undefined, {
					requiredSecrets: ['MAESTRO_TEST_DEPLOY_TOKEN'],
				});
				await driveSpawnToCompletion(declared, 0, CLAUDE_OK());
				expect(spawnCall().options.env.MAESTRO_TEST_DEPLOY_TOKEN).toBe('sentinel-cli-91f2');

				const other = spawnAgent('claude-code', '/p', 'hi');
				await driveSpawnToCompletion(other, 0, CLAUDE_OK());
				const lastEnv = (
					mockSpawn.mock.calls.at(-1) as [string, string[], { env: NodeJS.ProcessEnv }]
				)[2].env;
				expect(mockSpawn).toHaveBeenCalledTimes(2);
				expect(lastEnv.MAESTRO_TEST_DEPLOY_TOKEN).toBeUndefined();

				expect(process.env.MAESTRO_TEST_DEPLOY_TOKEN).toBeUndefined();
				expect(stderr.mock.calls.flat().map(String).join('\n')).not.toContain('sentinel-cli-91f2');
			} finally {
				if (prevCredentials === undefined) delete process.env.CREDENTIALS_DIRECTORY;
				else process.env.CREDENTIALS_DIRECTORY = prevCredentials;
				readMock.mockImplementation(fallback ?? (() => undefined as never));
				actualFs.rmSync(credentials, { recursive: true, force: true });
			}
		});

		it('session customEnvVars wins over agent-level customEnvVars', async () => {
			mockReadAgentConfig.mockReturnValue({
				customEnvVars: { MAESTRO_TEST_LAYER: 'agent' },
			});

			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				customEnvVars: { MAESTRO_TEST_LAYER: 'session' },
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const { options } = spawnCall();
			expect(options.env.MAESTRO_TEST_LAYER).toBe('session');
		});

		// `maestro-cli send`: the spawned agent is a consult made on a chain, and
		// its own consults have to spend that chain's budget from its own place.
		describe('consultChain', () => {
			const CHAIN = 'MAESTRO_CONSULT_CHAIN';
			const DEPTH = 'MAESTRO_CONSULT_DEPTH';

			afterEach(() => {
				vi.unstubAllEnvs();
			});

			it('states the chain in the spawned agent env, over the one this process inherited', async () => {
				// The caller's own place: same chain, one hop up.
				vi.stubEnv(CHAIN, 'chain-a');
				vi.stubEnv(DEPTH, '1');

				const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
					consultChain: { chainId: 'chain-a', depth: 2 },
				});
				await driveSpawnToCompletion(p, 0, CLAUDE_OK());

				const { options } = spawnCall();
				expect(options.env[CHAIN]).toBe('chain-a');
				expect(options.env[DEPTH]).toBe('2');
			});

			it('states it for a JSON-line agent too', async () => {
				vi.stubEnv(CHAIN, '');
				vi.stubEnv(DEPTH, '');

				const p = spawnAgent('opencode', '/p', 'hi', undefined, {
					consultChain: { chainId: 'chain-b', depth: 0 },
				});
				await driveSpawnToCompletion(p, 0);

				const { options } = spawnCall();
				expect(options.env[CHAIN]).toBe('chain-b');
				expect(options.env[DEPTH]).toBe('0');
			});

			it('leaves the inherited chain alone when the spawn states none', async () => {
				vi.stubEnv(CHAIN, 'chain-a');
				vi.stubEnv(DEPTH, '1');

				const p = spawnAgent('claude-code', '/p', 'hi');
				await driveSpawnToCompletion(p, 0, CLAUDE_OK());

				const { options } = spawnCall();
				expect(options.env[CHAIN]).toBe('chain-a');
				expect(options.env[DEPTH]).toBe('1');
			});
		});

		it('shell env wins over agent defaultEnvVars when user has no customEnvVars', async () => {
			// Regression: agent.defaultEnvVars must NOT silently override a value
			// the shell already exports. OpenCode has OPENCODE_CONFIG_CONTENT in
			// its defaultEnvVars - if the shell sets it, that shell value should
			// survive to the spawned process.
			// `isolateAgentEnv` restores the real value after the test.
			process.env.OPENCODE_CONFIG_CONTENT = 'shell-wins';

			const p = spawnAgent('opencode', '/p', 'hi');
			await driveSpawnToCompletion(p, 0);

			const { options } = spawnCall();
			expect(options.env.OPENCODE_CONFIG_CONTENT).toBe('shell-wins');
		});

		it('passes the inherited environment through without stripping it', async () => {
			// The CLI runs from the user's own shell, not from Electron, so what
			// that shell exported reaches the agent as it is.
			const saved = process.env.ELECTRON_RUN_AS_NODE;
			process.env.ELECTRON_RUN_AS_NODE = '1';
			try {
				const p = spawnAgent('opencode', '/p', 'hi');
				await driveSpawnToCompletion(p, 0);

				const { options } = spawnCall();
				expect(options.env.ELECTRON_RUN_AS_NODE).toBe('1');
			} finally {
				if (saved === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
				else process.env.ELECTRON_RUN_AS_NODE = saved;
			}
		});

		it('agent defaultEnvVars is applied when the shell has not set it', async () => {
			// Complements the "shell wins" test: when the shell does NOT export
			// the key, the agent default must still reach the spawned process.
			// `isolateAgentEnv` has already cleared the key for this test.
			const p = spawnAgent('opencode', '/p', 'hi');
			await driveSpawnToCompletion(p, 0);

			const { options } = spawnCall();
			expect(options.env.OPENCODE_CONFIG_CONTENT).toContain('"permission"');
		});

		it("keeps the user's OpenCode deny rules on a local spawn (#2265)", async () => {
			vi.mocked(withOpenCodeUserDenyRules).mockImplementationOnce(async (env) => ({
				...env,
				OPENCODE_CONFIG_CONTENT: 'with-user-denies',
			}));
			const p = spawnAgent('opencode', '/p', 'hi');
			await driveSpawnToCompletion(p, 0);

			expect(withOpenCodeUserDenyRules).toHaveBeenCalledWith(
				expect.objectContaining({
					OPENCODE_CONFIG_CONTENT: expect.stringContaining('"permission"'),
				}),
				'/p'
			);
			expect(spawnCall().options.env.OPENCODE_CONFIG_CONTENT).toBe('with-user-denies');
		});

		it('applies customModel via configOptions argBuilder for Claude', async () => {
			const p = spawnAgent('claude-code', '/p', 'hi', undefined, { customModel: 'opus' });
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const { args } = spawnCall();
			const modelIdx = args.indexOf('--model');
			expect(modelIdx).toBeGreaterThanOrEqual(0);
			expect(args[modelIdx + 1]).toBe('opus');
		});

		it('applies customModel for Codex (JSON-line agent)', async () => {
			const p = spawnAgent('codex', '/p', 'hi', undefined, { customModel: 'gpt-5.3-codex' });
			await driveSpawnToCompletion(p, 0, CODEX_INIT());

			const { args } = spawnCall();
			const modelIdx = args.indexOf('-m');
			expect(modelIdx).toBeGreaterThanOrEqual(0);
			expect(args[modelIdx + 1]).toBe('gpt-5.3-codex');
		});

		it('does not add --model when customModel is empty', async () => {
			const p = spawnAgent('claude-code', '/p', 'hi');
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const { args } = spawnCall();
			expect(args).not.toContain('--model');
		});
	});

	describe("spawnAgent: the agent's model source", () => {
		isolateAgentEnv();

		const OLLAMA = {
			id: 'ep-ollama',
			name: 'Ollama',
			kind: 'ollama',
			baseUrl: 'http://127.0.0.1:11434',
			enabled: true,
		};
		const QWEN = { type: 'source', endpointId: OLLAMA.id, model: 'qwen3:latest' };
		const ready = (toolType: string, key?: string) => ({
			kind: 'ready',
			runOn: { toolType, target: QWEN, endpoint: OLLAMA, key },
			model: QWEN.model,
			label: 'qwen3:latest on Ollama',
		});

		beforeEach(() => {
			mockSpawn.mockReturnValue(mockChild);
		});

		it('hands the stored target, the provider and the user vars to the lookup', async () => {
			const sshRemoteConfig = { enabled: false, remoteId: null };
			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				runOn: QWEN,
				customEnvVars: { FOO: 'bar' },
				sshRemoteConfig,
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			expect(mockPrepareCliRunOn).toHaveBeenCalledWith({
				toolType: 'claude-code',
				target: QWEN,
				userEnvVars: { FOO: 'bar' },
				sshRemoteConfig,
			});
		});

		it('points Claude Code at the source, with the model in place of its own', async () => {
			mockPrepareCliRunOn.mockResolvedValue(ready('claude-code'));

			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				runOn: QWEN,
				customModel: 'opus',
			});
			const result = await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			expect(result.success).toBe(true);
			const { args, options } = spawnCall();
			expect(args[args.indexOf('--model') + 1]).toBe('qwen3:latest');
			expect(args.filter((arg) => arg === '--model')).toHaveLength(1);
			expect(args).not.toContain('opus');
			expect(options.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:11434');
			expect(options.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('qwen3:latest');
			// Blank, so a key the shell holds for Anthropic is not sent to the source.
			expect(options.env.ANTHROPIC_API_KEY).toBe('');
		});

		it('gives Codex a provider of its own ahead of exec, and the model after it', async () => {
			mockPrepareCliRunOn.mockResolvedValue(ready('codex', 'sk-source'));

			const p = spawnAgent('codex', '/p', 'hi', undefined, { runOn: QWEN });
			await driveSpawnToCompletion(p, 0, CODEX_INIT());

			const { args, options } = spawnCall();
			const provider = args.findIndex((arg) => arg.startsWith('model_providers.maestro='));
			expect(provider).toBeGreaterThan(-1);
			expect(provider).toBeLessThan(args.indexOf('exec'));
			expect(args[provider]).toContain("base_url='http://127.0.0.1:11434/v1'");
			expect(args.indexOf('-m')).toBeGreaterThan(args.indexOf('exec'));
			expect(args[args.indexOf('-m') + 1]).toBe('qwen3:latest');
			expect(options.env.MAESTRO_RUN_ON_KEY).toBe('sk-source');
		});

		it('takes the place of the gateway', async () => {
			mockPrepareCliRunOn.mockResolvedValue(ready('claude-code'));

			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				runOn: QWEN,
				gatewayUrl: 'http://127.0.0.1:8787/anthropic',
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			expect(spawnCall().options.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:11434');
		});

		it('keeps Claude Code on claude --print when the agent selected the TUI', async () => {
			mockPrepareCliRunOn.mockResolvedValue(ready('claude-code'));
			// maestro-p is "present", as in the interactive token source test above.
			vi.mocked(fs.accessSync).mockReturnValue(undefined);
			vi.mocked(fs.existsSync).mockImplementation((p) => !String(p).endsWith('app.asar'));

			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				runOn: QWEN,
				enableMaestroP: true,
				maestroPMode: 'interactive',
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const { command, args, options } = spawnCall();
			// Not rewritten to maestro-p: the recipe was measured on `claude --print`.
			expect(command).not.toBe(process.execPath);
			expect(args.some((arg) => /maestro-p\.js$/.test(String(arg)))).toBe(false);
			expect(options.env.MAESTRO_CLAUDE_BIN).toBeUndefined();
		});

		it.each(['claude-code', 'codex'] as const)(
			"fails a %s turn by name when the target cannot run, and never spawns it on the provider's model",
			async (toolType) => {
				mockPrepareCliRunOn.mockResolvedValue({
					kind: 'refused',
					code: 'run-on-source-unreachable',
					message:
						'This agent is set to run on qwen3:latest on Ollama, but the source "Ollama" did not answer.',
				});

				const result = await spawnAgent(toolType, '/p', 'hi', undefined, { runOn: QWEN });

				expect(result.success).toBe(false);
				expect(result.error).toContain('set to run on qwen3:latest on Ollama');
				expect(mockSpawn).not.toHaveBeenCalled();
			}
		);

		it('fails the turn when the plan refuses the prepared target', async () => {
			// The source was switched off between the lookup and the plan.
			mockPrepareCliRunOn.mockResolvedValue({
				...ready('claude-code'),
				runOn: { toolType: 'claude-code', target: QWEN, endpoint: { ...OLLAMA, enabled: false } },
			});

			const result = await spawnAgent('claude-code', '/p', 'hi', undefined, { runOn: QWEN });

			expect(result.success).toBe(false);
			expect(result.error).toContain('the source "Ollama" is disabled');
			expect(mockSpawn).not.toHaveBeenCalled();
		});
	});

	describe('spawnAgent: effort refused by the provider', () => {
		isolateAgentEnv();

		// What `codex exec --json` prints when the API answers the effort with a
		// 400: the API's own JSON, carried as a string inside a JSONL event.
		const REFUSAL_LINE =
			JSON.stringify({
				type: 'error',
				message:
					'{"type":"error","error":{"message":"Unsupported value: \'low\' is not supported with the \'gpt-6-astra\' model. Supported values are: \'medium\', \'high\'.","type":"invalid_request_error","param":"reasoning.effort","code":"unsupported_value"},"status":400}',
			}) + '\n';

		let errorSpy: ReturnType<typeof vi.spyOn>;

		beforeEach(() => {
			mockSpawn.mockReturnValue(mockChild);
			errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		});

		afterEach(() => {
			errorSpy.mockRestore();
			resetEffortRejections();
		});

		/** Args of the Nth agent spawn (0-based). */
		const argsOfSpawn = (index: number) => mockSpawn.mock.calls[index][1] as string[];
		const effortArg = (args: string[]) =>
			args.find((arg) => arg.startsWith('model_reasoning_effort='));

		it.each([true, false])(
			'retries Codex once at a distinct configured effort (success=%s)',
			async (succeeds) => {
				mockReadAgentConfig.mockReturnValue({ reasoningEffort: 'medium' });
				const p = spawnAgent('codex', '/p', 'hi', 'codex-resume', {
					customEffort: 'low',
					customModel: 'gpt-6-astra',
				});

				await waitForSpawnCall(1);
				expect(effortArg(argsOfSpawn(0))).toBe('model_reasoning_effort="low"');
				mockStdout.emit('data', Buffer.from(REFUSAL_LINE));
				await yieldTick();
				(mockChild as EventEmitter).emit('close', 1);

				await waitForSpawnCall(2);
				expect(mockSpawn).toHaveBeenCalledTimes(2);
				expect(effortArg(argsOfSpawn(1))).toBe('model_reasoning_effort="medium"');
				for (const index of [0, 1]) {
					expect(argsOfSpawn(index)).toEqual(
						expect.arrayContaining(['-m', 'gpt-6-astra', 'resume', 'codex-resume'])
					);
				}
				await yieldTick();
				// A turn that closes with no final text reads as crashed, so the
				// retry answers before it exits.
				mockStdout.emit(
					'data',
					Buffer.from(
						succeeds
							? JSON.stringify({
									type: 'item.completed',
									item: { type: 'agent_message', text: 'hi' },
								}) + '\n'
							: REFUSAL_LINE.replaceAll("'low'", "'medium'").replace(
									"Supported values are: 'medium', 'high'.",
									"Supported values are: 'high'."
								)
					)
				);
				await yieldTick();
				(mockChild as EventEmitter).emit('close', succeeds ? 0 : 1);

				const result = await p;
				expect(result.success).toBe(succeeds);
				expect(mockSpawn).toHaveBeenCalledTimes(2);
				if (!succeeds) expect(result.error).toContain("Unsupported value: 'medium'");
				expect(errorSpy).toHaveBeenCalledWith(
					expect.stringContaining('codex rejected effort "low" for gpt-6-astra')
				);
			}
		);

		it('takes the refused value out of the ladder for the rest of the run', async () => {
			expect(resolveEffortLevel('codex', 'low')).toBe('low');

			const p = spawnAgent('codex', '/p', 'hi', undefined, { customEffort: 'low' });
			await waitForSpawnCall(1);
			mockStdout.emit('data', Buffer.from(REFUSAL_LINE));
			await yieldTick();
			(mockChild as EventEmitter).emit('close', 1);
			await waitForSpawnCall(2);
			await yieldTick();
			(mockChild as EventEmitter).emit('close', 0);
			await p;

			expect(resolveEffortLevel('codex', 'low')).toBeUndefined();
		});

		it('does not retry when the caller sent no effort', async () => {
			// The agent's own configured effort was refused: nothing Maestro chose
			// is left to drop, so the failure is returned as it is.
			const p = spawnAgent('codex', '/p', 'hi');
			await waitForSpawnCall(1);
			mockStdout.emit('data', Buffer.from(REFUSAL_LINE));
			await yieldTick();
			(mockChild as EventEmitter).emit('close', 1);

			const result = await p;
			expect(result.success).toBe(false);
			expect(mockSpawn).toHaveBeenCalledTimes(1);
		});

		describe.each([false, true])('Grok refusal (SSH=%s)', (remote) => {
			it.each([
				['automatic hint, equal inherited value', 'automatic', 'minimal'],
				['automatic hint, different inherited value', 'automatic', 'high'],
				['explicit ladder value, equal inherited value', 'minimal', 'minimal'],
				['explicit ladder value, different inherited value', 'minimal', 'high'],
				['provider-only effort', undefined, 'minimal'],
				['unknown provenance and default', undefined, undefined],
			] as const)(
				'preserves %s without an unqualified fallback',
				async (_label, chosen, inherited) => {
					// The caller can produce a real hint, but SpawnAgentOptions cannot
					// prove its provenance or authorize the diagnostic's offered fallback.
					const customEffort =
						chosen === 'automatic'
							? resolveEffortLevel('grok', 'low', ['minimal', 'high'])
							: chosen;
					expect(customEffort).toBe(chosen === 'automatic' ? 'minimal' : chosen);
					mockReadAgentConfig.mockReturnValue({ reasoningEffort: inherited });
					const accountEnv = { GROK_HOME: '/synthetic/account-a' };
					const sshRemoteConfig = remote ? { enabled: true, remoteId: 'r1' } : undefined;
					if (remote) {
						mockWrapSpawnWithSsh.mockResolvedValue({
							command: 'ssh',
							args: ['remotehost', ...remoteSignal.SSH_STDIN_REMOTE_SHELL],
							cwd: '/local',
							sshStdinScript: 'exec grok --prompt-file /synthetic-owned-file',
							sshRemoteUsed: { id: 'r1', name: 'r1', host: 'remotehost' },
						});
					}
					const options = {
						customEffort,
						customModel: 'grok-selected',
						customEnvVars: accountEnv,
						sshRemoteConfig,
					};
					const p = spawnAgent('grok', '/p', 'hi', 'grok-resume', options);
					await waitForSpawnCall();
					expect(mockSpawn).toHaveBeenCalledTimes(1);
					const args = remote
						? (mockWrapSpawnWithSsh.mock.calls[0][0].args as string[])
						: argsOfSpawn(0);
					expect(args).toEqual(
						expect.arrayContaining(['-m', 'grok-selected', '--resume', 'grok-resume'])
					);
					const effort = customEffort ?? inherited;
					if (effort) {
						expect(args.filter((arg) => arg === '--reasoning-effort')).toHaveLength(1);
						expect(args[args.indexOf('--reasoning-effort') + 1]).toBe(effort);
					} else {
						expect(args).not.toContain('--reasoning-effort');
					}
					if (remote) {
						expect(mockWrapSpawnWithSsh).toHaveBeenCalledWith(
							expect.objectContaining({
								cwd: '/p',
								agentBinaryName: 'grok',
								prompt: undefined,
								promptArtifact: expect.objectContaining({
									owner: 'remote',
									sshRemoteId: 'r1',
									content: JSON.stringify({ type: 'acp', content: [{ type: 'text', text: 'hi' }] }),
								}),
								customEnvVars: expect.objectContaining(accountEnv),
							}),
							sshRemoteConfig,
							expect.anything()
						);
						expect(spawnCall().command).toBe('ssh');
						expect(spawnCall().options).toMatchObject({ cwd: '/local' });
						expect(mockStdin.write).toHaveBeenCalledTimes(1);
						expect(mockStdin.write.mock.calls[0][0]).toContain('exec grok --prompt-file');
					} else {
						expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
						expect(spawnCall().options.env).toMatchObject(accountEnv);
					}
					const refusal =
						"--effort/--reasoning-effort: unknown effort level 'MINIMAL'; use one of: high";
					if (remote) mockStderr.emit('data', Buffer.from(refusal));
					else
						mockStdout.emit(
							'data',
							Buffer.from(JSON.stringify({ type: 'error', message: refusal }) + '\n')
						);
					await yieldTick();
					mockChild.emit('close', 1);
					const result = await p;
					expect(result).toMatchObject({ success: false, error: refusal });
					expect(mockSpawn).toHaveBeenCalledTimes(1);
					expect(mockWrapSpawnWithSsh).toHaveBeenCalledTimes(remote ? 1 : 0);
					expect(options).toEqual({
						customEffort,
						customModel: 'grok-selected',
						customEnvVars: accountEnv,
						sshRemoteConfig,
					});
					expect(getEffortRejection('grok', 'minimal')).toMatchObject({
						value: 'MINIMAL',
						supported: ['high'],
					});
					expect(getEffortRejection('grok', 'MiNiMaL')).toBe(getEffortRejection('grok', 'minimal'));
					expect(resolveEffortLevel('grok', 'low', ['minimal', 'high'])).toBeUndefined();
					expect(resolveEffortLevel('codex', 'low')).toBe('low');
					expect(errorSpy).toHaveBeenCalledWith(
						expect.stringContaining('grok rejected effort "MINIMAL"')
					);
					expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('Retrying'));
				}
			);
		});

		it('does not retry an ordinary failure', async () => {
			const p = spawnAgent('codex', '/p', 'hi', undefined, { customEffort: 'low' });
			await waitForSpawnCall(1);
			mockStderr.emit('data', Buffer.from('Not logged in\n'));
			await yieldTick();
			(mockChild as EventEmitter).emit('close', 1);

			const result = await p;
			expect(result.success).toBe(false);
			expect(mockSpawn).toHaveBeenCalledTimes(1);
		});

		it('keeps a successful answer and effort when a warning contains a refusal message', async () => {
			const message = JSON.parse(REFUSAL_LINE).message;
			const output = [
				{ type: 'item.completed', item: { type: 'error', message } },
				{ type: 'item.completed', item: { type: 'agent_message', text: 'Finished normally' } },
				{ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
			]
				.map((event) => JSON.stringify(event))
				.join('\n');
			const p = spawnAgent('codex', '/p', 'hi', undefined, { customEffort: 'low' });
			const result = await driveSpawnToCompletion(p, 0, output);

			expect(result.success).toBe(true);
			expect(result.response).toBe('Finished normally');
			expect(result.error).toBeUndefined();
			expect(errorSpy).toHaveBeenCalledWith(`Codex warning: ${message}`);
			expect(mockSpawn).toHaveBeenCalledTimes(1);
			expect(resolveEffortLevel('codex', 'low')).toBe('low');
		});

		it.each([
			['Reasoning summaries are unavailable', 'Codex warning: Reasoning summaries are unavailable'],
			[undefined, 'Codex warning'],
		])(
			'prints warning %s without treating it as the answer or the error',
			async (message, diagnostic) => {
				const output = JSON.stringify({ type: 'item.completed', item: { type: 'error', message } });
				const p = spawnAgent('codex', '/p', 'hi');
				const result = await driveSpawnToCompletion(p, 0, output);

				// rc fails a turn that produced no answer; what matters here is that
				// the warning is neither the answer nor the error it fails with.
				expect(result.success).toBe(false);
				expect(result.response).toBeUndefined();
				expect(result.error).toBe('Agent returned no final text');
				expect(errorSpy).toHaveBeenCalledWith(diagnostic);
				expect(mockSpawn).toHaveBeenCalledTimes(1);
			}
		);
	});

	describe('spawnAgent: SSH integration', () => {
		beforeEach(() => {
			mockSpawn.mockReturnValue(mockChild);
		});

		const sshWrapResult = (
			overrides: Partial<{
				command: string;
				args: string[];
				cwd: string;
				customEnvVars: Record<string, string> | undefined;
				sshStdinScript: string | undefined;
				sshRemoteUsed: { id: string; name: string; host: string } | null;
			}> = {}
		) => ({
			command: 'ssh',
			args: ['remotehost', 'claude --print -- hi'],
			cwd: '/home/user',
			customEnvVars: undefined,
			prompt: undefined,
			sshStdinScript: undefined,
			sshRemoteUsed: { id: 'r1', name: 'r1', host: 'remotehost' },
			...overrides,
		});

		it('does NOT invoke the SSH wrapper when sshRemoteConfig is undefined', async () => {
			const p = spawnAgent('claude-code', '/p', 'hi');
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
			const { command } = spawnCall();
			expect(command).not.toBe('ssh');
		});

		it('does NOT invoke the SSH wrapper when sshRemoteConfig.enabled is false', async () => {
			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: false, remoteId: null },
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
		});

		it('invokes the SSH wrapper and replaces command/args when remote resolves', async () => {
			mockWrapSpawnWithSsh.mockResolvedValue(sshWrapResult());

			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'r1' },
			});
			const result = await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			expect(result.success).toBe(true);
			expect(mockWrapSpawnWithSsh).toHaveBeenCalledTimes(1);
			const { command, args } = spawnCall();
			expect(command).toBe('ssh');
			expect(args).toEqual(['remotehost', 'claude --print -- hi']);
		});

		// A remote inherits nothing from this process, so the chain reaches the
		// agent only through the env the wrapper is handed.
		it('carries the consult chain to the remote agent', async () => {
			mockWrapSpawnWithSsh.mockResolvedValue(sshWrapResult());

			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'r1' },
				consultChain: { chainId: 'chain-a', depth: 2 },
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			expect(mockWrapSpawnWithSsh.mock.calls[0][0]).toMatchObject({
				customEnvVars: { MAESTRO_CONSULT_CHAIN: 'chain-a', MAESTRO_CONSULT_DEPTH: '2' },
			});
		});

		it('writes sshStdinScript to child.stdin when large-prompt passthrough is used', async () => {
			const script = '#!/bin/bash\nexec claude --print\nbig prompt here';
			mockWrapSpawnWithSsh.mockResolvedValue(
				sshWrapResult({ args: ['remotehost', '/bin/bash'], sshStdinScript: script })
			);

			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'r1' },
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			expect(mockStdin.write).toHaveBeenCalledWith(script, expect.any(Function));
			expect(mockStdin.end).toHaveBeenCalled();
			// write() must run BEFORE end() (first call of write precedes first end)
			expect(mockStdin.write.mock.invocationCallOrder[0]).toBeLessThan(
				mockStdin.end.mock.invocationCallOrder[0]
			);
		});

		it('does NOT write to stdin when running locally (no sshStdinScript)', async () => {
			const p = spawnAgent('claude-code', '/p', 'hi');
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			expect(mockStdin.write).not.toHaveBeenCalled();
			expect(mockStdin.end).toHaveBeenCalled();
		});

		it('returns a clear error when SSH is enabled but the remote is unresolvable', async () => {
			const result = await spawnAgent('claude-code', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'missing-remote' },
			});

			expect(result.success).toBe(false);
			expect(result.error).toMatch(/SSH remote execution is enabled/i);
			expect(result.error).toContain('"missing-remote" no longer exists');
			// Must not fall through to a local spawn - user explicitly opted into SSH
			expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
			expect(mockSpawn).not.toHaveBeenCalled();
		});

		it('names a disabled remote instead of calling it missing', async () => {
			mockReadSshRemotes.mockReturnValue([
				{ id: 'r1', name: 'Build Box', host: 'remotehost', enabled: false },
			]);

			const result = await spawnAgent('claude-code', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'r1' },
			});

			expect(result.success).toBe(false);
			expect(result.error).toContain('"Build Box" is disabled');
			expect(mockSpawn).not.toHaveBeenCalled();
		});

		it('still fails if the wrapper cannot resolve a remote the plan found', async () => {
			mockWrapSpawnWithSsh.mockResolvedValue(
				sshWrapResult({ command: 'claude', args: [], cwd: '/p', sshRemoteUsed: null })
			);

			const result = await spawnAgent('claude-code', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'r1' },
			});

			expect(result.success).toBe(false);
			expect(result.error).toMatch(/could not be resolved/i);
			expect(mockSpawn).not.toHaveBeenCalled();
		});

		it('hard-fails for JSON-line agents (Codex) when SSH remote is unresolvable', async () => {
			const result = await spawnAgent('codex', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'gone' },
			});

			expect(result.success).toBe(false);
			expect(result.error).toContain('"gone" no longer exists');
			expect(mockSpawn).not.toHaveBeenCalled();
		});

		it('forwards agent binaryName (not local path) to the SSH wrapper', async () => {
			mockGetAgentCustomPath.mockReturnValue('/opt/local/claude');
			mockWrapSpawnWithSsh.mockResolvedValue(sshWrapResult({ args: ['remotehost'] }));

			// Explicit API token source so the remote command stays `claude`.
			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'r1' },
				enableMaestroP: false,
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const [wrapConfig] = mockWrapSpawnWithSsh.mock.calls[0] as [
				{ agentBinaryName?: string; command: string },
			];
			expect(wrapConfig.agentBinaryName).toBe('claude');
			// local `command` may be a resolved path, but agentBinaryName is what
			// the wrapper actually uses for the remote invocation.
		});

		it('defaults an UNCONFIGURED SSH agent to claude --print, NOT the remote TUI', async () => {
			// The CLI cannot probe the remote for maestro-p and it may not be
			// installed there, so an agent that never chose a token source must
			// default to API (claude) over SSH - never optimistically exec maestro-p.
			mockWrapSpawnWithSsh.mockResolvedValue(sshWrapResult({ args: ['remotehost'] }));

			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'r1' },
				// enableMaestroP intentionally omitted (unconfigured).
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const [wrapConfig] = mockWrapSpawnWithSsh.mock.calls[0] as [
				{ agentBinaryName?: string; args: string[] },
			];
			expect(wrapConfig.agentBinaryName).toBe('claude');
			expect(wrapConfig.agentBinaryName).not.toBe('maestro-p');
		});

		it('runs maestro-p on the remote host when the agent selected the TUI token source', async () => {
			// Honoring the token source across the board: an SSH agent set to
			// interactive (TUI) drives the remote maestro-p on the Max plan instead
			// of `claude --print`, mirroring the desktop SSH remote-interactive path.
			mockWrapSpawnWithSsh.mockResolvedValue(sshWrapResult({ args: ['remotehost'] }));

			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'r1' },
				enableMaestroP: true,
				maestroPMode: 'interactive',
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const [wrapConfig] = mockWrapSpawnWithSsh.mock.calls[0] as [
				{ agentBinaryName?: string; args: string[] },
			];
			// Remote command is maestro-p (not claude), with the interactive flag
			// prepended ahead of the headless batch args.
			expect(wrapConfig.agentBinaryName).toBe('maestro-p');
			expect(wrapConfig.args).toContain('--dangerously-skip-permissions');
		});

		it('passes session customArgs through to the SSH wrapper (baseline args include them)', async () => {
			mockWrapSpawnWithSsh.mockResolvedValue(sshWrapResult({ args: ['remotehost'] }));

			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'r1' },
				customArgs: '--ssh-injected-flag',
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const [wrapConfig] = mockWrapSpawnWithSsh.mock.calls[0] as [{ args: string[] }];
			expect(wrapConfig.args).toContain('--ssh-injected-flag');
		});

		it('passes session customEnvVars through to the SSH wrapper (env reaches remote host)', async () => {
			mockWrapSpawnWithSsh.mockResolvedValue(sshWrapResult({ args: ['remotehost'] }));

			const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'r1' },
				customEnvVars: { REMOTE_TOKEN: 'abc' },
			});
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const [wrapConfig] = mockWrapSpawnWithSsh.mock.calls[0] as [
				{ customEnvVars?: Record<string, string> },
			];
			expect(wrapConfig.customEnvVars).toBeDefined();
			expect(wrapConfig.customEnvVars!.REMOTE_TOKEN).toBe('abc');
		});

		it('forwards agent defaultEnvVars to the SSH wrapper even without user customEnvVars', async () => {
			// Defaults must still reach the remote host (which has no shell env
			// to fall back on). Session customEnvVars is omitted here - we're
			// asserting that the default-only path survived the env-layer fix.
			mockWrapSpawnWithSsh.mockResolvedValue(sshWrapResult({ args: ['remotehost'] }));

			const p = spawnAgent('opencode', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'r1' },
			});
			await driveSpawnToCompletion(p, 0);

			const [wrapConfig] = mockWrapSpawnWithSsh.mock.calls[0] as [
				{ customEnvVars?: Record<string, string> },
			];
			expect(wrapConfig.customEnvVars).toBeDefined();
			expect(wrapConfig.customEnvVars!.OPENCODE_CONFIG_CONTENT).toContain('"permission"');
		});
	});

	describe('spawnAgent: local binary resolution (#1608)', () => {
		// A COLD detection cache is this bug's precondition - `goal-runner` and
		// `batch-processor` reach `spawnAgent()` without any prior `detectAgent()`,
		// so nothing has populated it. The suites above warm the shared module's
		// cache, so every test here takes a fresh module instance instead.
		async function freshSpawner() {
			vi.resetModules();
			return import('../../../cli/services/agent-spawner');
		}

		beforeEach(() => {
			mockSpawn.mockReturnValue(mockChild);
		});

		it('execs the resolved npm .cmd shim on Windows rather than a bare binaryName', async () => {
			// No Windows CI leg runs this path, so the platform is mocked. Node
			// cannot exec a bare `claude` on Windows at all: CreateProcess does not
			// apply PATHEXT, so the `.cmd` shim npm installs is never found.
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
			const shim = 'C:\\Users\\t\\AppData\\Roaming\\npm\\claude.cmd';
			pathProbeResolver = () => shim;

			try {
				const { spawnAgent: freshSpawnAgent } = await freshSpawner();
				const result = await driveSpawnToCompletion(
					freshSpawnAgent('claude-code', 'C:\\project', 'hi'),
					0,
					CLAUDE_OK()
				);

				expect(result.success).toBe(true);
				expect(spawnCall().command).toBe(shim);
			} finally {
				Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
			}
		});

		it('sends a Windows codex.cmd prompt over stdin, not the cmd.exe command line (#1971)', async () => {
			// A `.cmd` shim starts through cmd.exe, which caps the command line at
			// 8191 characters and ends it at a line break. An Auto Run prompt fit
			// the 30,000-character CreateProcess check, so it stayed in argv and
			// the spawn failed with ENAMETOOLONG.
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
			const shim = 'C:\\Users\\t\\AppData\\Roaming\\npm\\codex.cmd';
			pathProbeResolver = () => shim;
			const prompt = `# Task\n\n${'x'.repeat(9000)}\n- [ ] create a one-line file`;

			try {
				const { spawnAgent: freshSpawnAgent } = await freshSpawner();
				await driveSpawnToCompletion(
					freshSpawnAgent('codex', 'C:\\project', prompt),
					0,
					CODEX_INIT()
				);

				const { args } = spawnCall();
				expect(args.some((arg) => arg.includes('create a one-line file'))).toBe(false);
				const written = mockStdin.write.mock.calls.map((call) => String(call[0])).join('');
				expect(written).toContain('create a one-line file');
				expect(mockStdin.end).toHaveBeenCalled();
			} finally {
				Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
			}
		});

		it('resolves a JSON-line agent on a cold cache too', async () => {
			mockCheckBinaryExists.mockResolvedValue({ exists: true, path: '/opt/homebrew/bin/codex' });

			const { spawnAgent: freshSpawnAgent } = await freshSpawner();
			await driveSpawnToCompletion(freshSpawnAgent('codex', '/p', 'hi'), 0, CODEX_INIT());

			expect(spawnCall().command).toBe('/opt/homebrew/bin/codex');
		});

		it('selects the desktop Codex binary before the generic PATH probe', async () => {
			mockCheckBinaryExists.mockResolvedValue({
				exists: true,
				path: '/home/user/.local/bin/codex',
			});
			pathProbeResolver = () => '/home/user/.nvm/bin/codex';

			const { spawnAgent: freshSpawnAgent } = await freshSpawner();
			await driveSpawnToCompletion(freshSpawnAgent('codex', '/p', 'hi'), 0, CODEX_INIT());

			expect(spawnCall().command).toBe('/home/user/.local/bin/codex');
			expect(mockCheckBinaryExists).toHaveBeenCalledWith('codex');
		});

		it("honors the user's configured custom path on a cold cache", async () => {
			// `detectAgent()` is the only reader of `getAgentCustomPath()`, so before
			// this a playbook run silently ignored the binary the user pointed at
			// and ran whatever PATH offered.
			mockGetAgentCustomPath.mockReturnValue('/custom/bin/codex');
			vi.mocked(fs.promises.stat).mockResolvedValue({ isFile: () => true } as fs.Stats);
			vi.mocked(fs.promises.access).mockResolvedValue(undefined);

			const { spawnAgent: freshSpawnAgent } = await freshSpawner();
			await driveSpawnToCompletion(freshSpawnAgent('codex', '/p', 'hi'), 0, CODEX_INIT());

			expect(spawnCall().command).toBe('/custom/bin/codex');
			expect(mockCheckBinaryExists).not.toHaveBeenCalled();
		});

		it("runs the agent's own custom path over the provider-level one", async () => {
			// `maestro-cli send` used to ignore `SessionInfo.customPath`, so an agent
			// pinned to its own binary ran the provider's (or PATH's) Claude instead,
			// while the desktop tab ran the pinned one.
			mockGetAgentCustomPath.mockReturnValue('/provider/bin/claude');
			vi.mocked(fs.promises.stat).mockResolvedValue({ isFile: () => true } as fs.Stats);
			vi.mocked(fs.promises.access).mockResolvedValue(undefined);

			const { spawnAgent: freshSpawnAgent } = await freshSpawner();
			await driveSpawnToCompletion(
				freshSpawnAgent('claude-code', '/p', 'hi', undefined, {
					sessionCustomPath: '/agent/bin/claude',
				}),
				0,
				CLAUDE_OK()
			);

			expect(spawnCall().command).toBe('/agent/bin/claude');
		});

		it("falls back to the provider's binary, with a warning, when the agent's own path is not executable", async () => {
			mockGetAgentCustomPath.mockReturnValue('/provider/bin/claude');
			vi.mocked(fs.promises.stat).mockImplementation(async (p) => {
				// Windows also probes `missing.exe` / `.cmd`, so match the stem.
				if (String(p).startsWith('/agent/bin/missing')) throw new Error('ENOENT');
				return { isFile: () => true } as fs.Stats;
			});
			vi.mocked(fs.promises.access).mockResolvedValue(undefined);
			const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);

			const { spawnAgent: freshSpawnAgent } = await freshSpawner();
			await driveSpawnToCompletion(
				freshSpawnAgent('claude-code', '/p', 'hi', undefined, {
					sessionCustomPath: '/agent/bin/missing',
				}),
				0,
				CLAUDE_OK()
			);

			expect(spawnCall().command).toBe('/provider/bin/claude');
			expect(warn.mock.calls.some(([line]) => String(line).includes('/agent/bin/missing'))).toBe(
				true
			);
			warn.mockRestore();
		});

		it('falls back to the bare binaryName when nothing resolves', async () => {
			// Unchanged behavior on a machine where the probe comes up empty: the
			// spawn is still attempted so the user gets the real ENOENT, rather
			// than being refused by the resolver.
			pathProbeResolver = () => undefined;

			const { spawnAgent: freshSpawnAgent } = await freshSpawner();
			await driveSpawnToCompletion(freshSpawnAgent('claude-code', '/p', 'hi'), 0, CLAUDE_OK());

			expect(spawnCall().command).toBe('claude');
		});

		it('leaves an SSH spawn on the bare binaryName', async () => {
			// A path resolved on THIS machine names nothing on the remote host,
			// which resolves the command through its own login-shell PATH.
			pathProbeResolver = () => '/usr/local/bin/claude';
			mockWrapSpawnWithSsh.mockResolvedValue({
				command: 'ssh',
				args: ['remotehost', 'claude --print -- hi'],
				cwd: '/home/user',
				customEnvVars: undefined,
				prompt: undefined,
				sshStdinScript: undefined,
				sshRemoteUsed: { id: 'r1', name: 'r1', host: 'remotehost' },
			});

			const { spawnAgent: freshSpawnAgent } = await freshSpawner();
			await driveSpawnToCompletion(
				freshSpawnAgent('claude-code', '/p', 'hi', undefined, {
					sshRemoteConfig: { enabled: true, remoteId: 'r1' },
				}),
				0,
				CLAUDE_OK()
			);

			const wrapConfig = mockWrapSpawnWithSsh.mock.calls[0][0];
			expect(wrapConfig.command).toBe('claude');
		});
	});

	describe('spawnAgent: regression', () => {
		beforeEach(() => {
			mockSpawn.mockReturnValue(mockChild);
		});

		it('uses the current transport for a stale native value on an unsupported provider', async () => {
			const pending = spawnAgent('codex', '/p', 'hi', undefined, {
				harnessControlMode: 'native',
			});
			await driveSpawnToCompletion(pending, 0, CODEX_INIT());
			expect(mockSpawnNativeSdkAgent).not.toHaveBeenCalled();
			expect(mockSpawn).toHaveBeenCalled();
		});

		it('returns only the latest phase-less Codex answer after interim text and a tool', async () => {
			const onProgress = vi.fn();
			const pending = spawnAgent('codex', '/p', 'hi', undefined, { onProgress });
			const output =
				[
					{ type: 'item.completed', item: { type: 'agent_message', text: 'I will check.' } },
					{
						type: 'item.started',
						item: { type: 'command_execution', id: 'tool-1', command: 'secret' },
					},
					{
						type: 'item.completed',
						item: { type: 'command_execution', id: 'tool-1', status: 'completed' },
					},
					{ type: 'item.completed', item: { type: 'agent_message', text: 'The answer is 42.' } },
				]
					.map(JSON.stringify)
					.join('\n') + '\n';
			const result = await driveSpawnToCompletion(pending, 0, output);
			expect(result.response).toBe('The answer is 42.');
			expect(
				onProgress.mock.calls.map(([event]) =>
					event.type === 'commentary' ? event.text : event.type
				)
			).toEqual(['tool', 'tool', 'I will check.']);
			expect(JSON.stringify(onProgress.mock.calls)).not.toContain('The answer is 42.');
		});

		it('honors explicit Codex commentary and final phases across duplicate representations', async () => {
			const onProgress = vi.fn();
			const pending = spawnAgent('codex', '/p', 'hi', undefined, { onProgress });
			const output =
				[
					{
						type: 'event_msg',
						payload: { type: 'agent_message', phase: 'commentary', message: 'Checking files' },
					},
					{
						type: 'response_item',
						payload: {
							type: 'message',
							role: 'assistant',
							phase: 'commentary',
							content: [{ type: 'output_text', text: 'Checking files' }],
						},
					},
					{ type: 'response_item', payload: { type: 'reasoning', summary: ['PRIVATE'] } },
					{
						type: 'item.completed',
						item: { type: 'agent_message', phase: 'final', text: 'Done.' },
					},
					{
						type: 'event_msg',
						payload: { type: 'agent_message', phase: 'final', message: 'Done.' },
					},
				]
					.map(JSON.stringify)
					.join('\n') + '\n';
			const result = await driveSpawnToCompletion(pending, 0, output);
			expect(result.response).toBe('Done.');
			expect(onProgress.mock.calls.map(([event]) => event.text)).toEqual(['Checking files']);
			expect(JSON.stringify(onProgress.mock.calls)).not.toContain('PRIVATE');
		});

		it('keeps only the last distinct phase-less candidate and confirms earlier ones as progress', async () => {
			const onProgress = vi.fn();
			const pending = spawnAgent('codex', '/p', 'hi', undefined, { onProgress });
			const output =
				[
					{ type: 'item.completed', item: { type: 'agent_message', text: 'First' } },
					{ type: 'event_msg', payload: { type: 'agent_message', message: 'First' } },
					{ type: 'item.completed', item: { type: 'agent_message', text: 'Second' } },
					{ type: 'item.completed', item: { type: 'agent_message', text: 'Third' } },
				]
					.map(JSON.stringify)
					.join('\n') + '\n';
			const result = await driveSpawnToCompletion(pending, 0, output);
			expect(result.response).toBe('Third');
			expect(onProgress.mock.calls.map(([event]) => event.text)).toEqual(['First', 'Second']);
		});

		it('does not report a phase-less duplicate of the explicit final as progress', async () => {
			const onProgress = vi.fn();
			const pending = spawnAgent('codex', '/p', 'hi', undefined, { onProgress });
			const output =
				[
					{ type: 'item.completed', item: { type: 'agent_message', text: 'Done' } },
					{
						type: 'event_msg',
						payload: { type: 'agent_message', phase: 'final', message: 'Done' },
					},
				]
					.map(JSON.stringify)
					.join('\n') + '\n';
			const result = await driveSpawnToCompletion(pending, 0, output);
			expect(result.response).toBe('Done');
			expect(onProgress).not.toHaveBeenCalled();
		});

		it('fails a Codex turn containing only commentary or reasoning', async () => {
			const pending = spawnAgent('codex', '/p', 'hi');
			const output =
				[
					{
						type: 'event_msg',
						payload: { type: 'agent_message', phase: 'commentary', message: 'Working' },
					},
					{ type: 'item.completed', item: { type: 'reasoning', text: 'PRIVATE' } },
				]
					.map(JSON.stringify)
					.join('\n') + '\n';
			const result = await driveSpawnToCompletion(pending, 0, output);
			expect(result).toMatchObject({ success: false, error: 'Agent returned no final text' });
			expect(result.response).toBeUndefined();
		});

		it.each([
			{ exitCode: 1, signal: null },
			{ exitCode: null, signal: 'SIGTERM' },
		])('preserves Codex stderr on a failed exit: %j', async ({ exitCode, signal }) => {
			const pending = spawnAgent('codex', '/p', 'hi');
			await new Promise((resolve) => setTimeout(resolve, 0));
			mockStderr.emit('data', Buffer.from('Provider configuration unavailable\n'));
			mockChild.emit('close', exitCode, signal);
			const result = await pending;
			expect(result).toMatchObject({
				success: false,
				outcome: 'crashed',
				error: 'Provider configuration unavailable\n',
			});
			expect(result.response).toBeUndefined();
		});

		it('uses the same Codex answer and progress contract over SSH', async () => {
			mockWrapSpawnWithSsh.mockResolvedValue({
				command: 'ssh',
				args: ['remote'],
				cwd: '/p',
				customEnvVars: undefined,
				prompt: undefined,
				sshStdinScript: undefined,
				sshRemoteUsed: { id: 'remote', name: 'remote', host: 'remotehost' },
			});
			const onProgress = vi.fn();
			const pending = spawnAgent('codex', '/p', 'hi', undefined, {
				sshRemoteConfig: { enabled: true, remoteId: 'r1' },
				onProgress,
			});
			const output =
				[
					{ type: 'item.completed', item: { type: 'agent_message', text: 'Looking' } },
					{ type: 'item.completed', item: { type: 'agent_message', text: 'Found it' } },
				]
					.map(JSON.stringify)
					.join('\n') + '\n';
			const result = await driveSpawnToCompletion(pending, 0, output);
			expect(result.response).toBe('Found it');
			expect(onProgress.mock.calls.map(([event]) => event.text)).toEqual(['Looking']);
		});

		it('keeps concurrent Codex sends isolated and stops progress after close', async () => {
			const createChild = () =>
				Object.assign(new EventEmitter(), {
					stdin: { end: vi.fn(), write: vi.fn(), on: vi.fn() },
					stdout: Object.assign(new EventEmitter(), { setEncoding: vi.fn(), destroy: vi.fn() }),
					stderr: Object.assign(new EventEmitter(), { setEncoding: vi.fn(), destroy: vi.fn() }),
				});
			const first = createChild();
			const second = createChild();
			mockSpawn.mockReturnValueOnce(first).mockReturnValueOnce(second);
			const firstProgress = vi.fn();
			const secondProgress = vi.fn();
			const firstPending = spawnAgent('codex', '/p', 'one', undefined, {
				onProgress: firstProgress,
			});
			const secondPending = spawnAgent('codex', '/p', 'two', undefined, {
				onProgress: secondProgress,
			});
			await waitForSpawnCall(2);
			first.stdout.emit(
				'data',
				Buffer.from(
					'{"type":"item.completed","item":{"type":"agent_message","text":"First interim"}}\n'
				)
			);
			second.stdout.emit(
				'data',
				Buffer.from(
					'{"type":"item.completed","item":{"type":"agent_message","text":"Second final"}}\n'
				)
			);
			first.stdout.emit(
				'data',
				Buffer.from(
					'{"type":"item.completed","item":{"type":"agent_message","text":"First final"}}\n'
				)
			);
			second.emit('close', 0);
			first.emit('close', 0);
			expect((await firstPending).response).toBe('First final');
			expect((await secondPending).response).toBe('Second final');
			expect(firstProgress.mock.calls.map(([event]) => event.text)).toEqual(['First interim']);
			expect(secondProgress).not.toHaveBeenCalled();
			first.stdout.emit(
				'data',
				Buffer.from(
					'{"type":"event_msg","payload":{"type":"agent_message","phase":"commentary","message":"late"}}\n'
				)
			);
			expect(firstProgress).toHaveBeenCalledTimes(1);
		});

		it('does not emit late progress or return a candidate after cancellation', async () => {
			const controller = new AbortController();
			const onProgress = vi.fn();
			const pending = spawnAgent('codex', '/p', 'hi', undefined, {
				signal: controller.signal,
				onProgress,
			});
			await waitForSpawnCall();
			controller.abort();
			mockStdout.emit(
				'data',
				Buffer.from(
					'{"type":"event_msg","payload":{"type":"agent_message","phase":"commentary","message":"late"}}\n'
				)
			);
			mockChild.emit('close', null, 'SIGTERM');
			expect(await pending).toMatchObject({
				success: false,
				error: 'Agent run cancelled',
			});
			expect(onProgress).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ type: 'activity', text: 'Agent run cancelled' })
			);
		});

		it('streams Codex public commentary and tool status without raw arguments or reasoning', async () => {
			const onProgress = vi.fn();
			const p = spawnAgent('codex', '/p', 'hi', undefined, { onProgress });
			const lines =
				[
					{
						type: 'event_msg',
						payload: { type: 'agent_message', phase: 'commentary', message: 'Checking files' },
					},
					{
						type: 'response_item',
						payload: {
							type: 'function_call',
							name: 'functions.exec_command',
							call_id: 'c1',
							arguments: '{"cmd":"SECRET_ARGUMENT"}',
						},
					},
					{
						type: 'response_item',
						payload: { type: 'function_call_output', call_id: 'c1', output: 'SECRET_OUTPUT' },
					},
					{ type: 'response_item', payload: { type: 'reasoning', summary: ['SECRET_REASONING'] } },
					{ type: 'item.completed', item: { type: 'agent_message', text: 'final answer' } },
				]
					.map((line) => JSON.stringify(line))
					.join('\n') + '\n';
			await driveSpawnToCompletion(p, 0, lines);
			expect(onProgress.mock.calls.map(([event]) => ({ ...event, at: undefined }))).toEqual([
				{ type: 'commentary', text: 'Checking files', at: undefined },
				{
					type: 'tool',
					tool: 'functions.exec_command',
					status: 'started',
					summary: 'Running shell command',
					at: undefined,
				},
				{
					type: 'tool',
					tool: 'functions.exec_command',
					status: 'completed',
					summary: 'Running shell command',
					at: undefined,
				},
			]);
			expect(JSON.stringify(onProgress.mock.calls)).not.toMatch(/SECRET_/);
		});

		it('labels Codex exec wrappers and file actions without exposing nested arguments', async () => {
			const onProgress = vi.fn();
			const p = spawnAgent('codex', '/p', 'hi', undefined, { onProgress });
			const lines =
				[
					{
						type: 'response_item',
						payload: {
							type: 'function_call',
							name: 'functions.exec',
							call_id: 'wrapper',
							arguments: 'const r = await tools.exec_command({cmd: "SECRET_COMMAND"});',
						},
					},
					{
						type: 'response_item',
						payload: {
							type: 'function_call',
							name: 'Read',
							call_id: 'file',
							arguments: JSON.stringify({
								file_path: '/SECRET_DIRECTORY/src/main.ts',
								content: 'SECRET_CONTENT',
							}),
						},
					},
					{
						type: 'response_item',
						payload: {
							type: 'function_call',
							name: 'functions.collaboration.spawn_agent',
							call_id: 'dispatch',
							arguments: JSON.stringify({ task_name: 'reviewer', message: 'SECRET_PROMPT' }),
						},
					},
					{
						type: 'response_item',
						payload: { type: 'function_call_output', call_id: 'file', output: 'SECRET_OUTPUT' },
					},
					{
						type: 'response_item',
						payload: { type: 'function_call_output', call_id: 'wrapper', output: 'SECRET_OUTPUT' },
					},
					{
						type: 'response_item',
						payload: { type: 'function_call_output', call_id: 'dispatch', output: 'SECRET_OUTPUT' },
					},
					{ type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
				]
					.map(JSON.stringify)
					.join('\n') + '\n';
			await driveSpawnToCompletion(p, 0, lines);
			expect(onProgress.mock.calls.map(([event]) => [event.status, event.summary])).toEqual([
				['started', 'Running shell command'],
				['started', 'Reading file main.ts'],
				['started', 'Dispatching to agent reviewer'],
				['completed', 'Reading file main.ts'],
				['completed', 'Running shell command'],
				['completed', 'Dispatching to agent reviewer'],
			]);
			expect(JSON.stringify(onProgress.mock.calls)).not.toMatch(/SECRET_/);
		});

		it('labels Claude file, shell, and Task actions with invocation scoped completions', async () => {
			const onProgress = vi.fn();
			const p = spawnAgent('claude-code', '/p', 'hi', undefined, { onProgress });
			const lines =
				[
					{
						type: 'assistant',
						message: {
							content: [
								{
									type: 'tool_use',
									id: 'read',
									name: 'Read',
									input: { file_path: '/SECRET_DIRECTORY/notes.md' },
								},
								{
									type: 'tool_use',
									id: 'bash',
									name: 'Bash',
									input: { command: 'SECRET_COMMAND' },
								},
								{
									type: 'tool_use',
									id: 'task',
									name: 'Task',
									input: { subagent_type: 'Explore', prompt: 'SECRET_PROMPT' },
								},
							],
						},
					},
					{
						type: 'user',
						message: {
							content: [
								{ type: 'tool_result', tool_use_id: 'bash', content: 'SECRET_OUTPUT' },
								{ type: 'tool_result', tool_use_id: 'read', content: 'SECRET_OUTPUT' },
								{ type: 'tool_result', tool_use_id: 'task', content: 'SECRET_OUTPUT' },
							],
						},
					},
					{ type: 'result', result: 'done' },
				]
					.map(JSON.stringify)
					.join('\n') + '\n';
			await driveSpawnToCompletion(p, 0, lines);
			expect(onProgress.mock.calls.map(([event]) => [event.status, event.summary])).toEqual([
				['started', 'Reading file notes.md'],
				['started', 'Running shell command'],
				['started', 'Dispatching to agent Explore'],
				['completed', 'Running shell command'],
				['completed', 'Reading file notes.md'],
				['completed', 'Dispatching to agent Explore'],
			]);
			expect(JSON.stringify(onProgress.mock.calls)).not.toMatch(/SECRET_/);
		});

		it.each(['codex', 'claude-code'] as const)(
			'streams safe detailed %s actions through the provider boundary',
			async (provider) => {
				const cases: Array<[string, unknown, string]> = [
					[
						'Read',
						{ file_path: '/PRIVATE_HOME/.codex/skills/research/SKILL.md' },
						'Reading skill research',
					],
					['Skill', { skill: 'research', args: 'PRIVATE_ARGS' }, 'Reading skill research'],
					['Skill', { skill: 'bad;PRIVATE' }, 'Reading skill'],
					['Read', { path: '/PRIVATE_HOME/src/main.ts' }, 'Reading file main.ts'],
					['Read', { path: 'PRIVATE\nfile.ts' }, 'Reading file'],
					['Skill', { skill: 'research\n' }, 'Reading skill'],
					['Glob', { pattern: '*.ts\n' }, 'Searching files'],
					['Bash', { command: 'cat README.md\n' }, 'Running shell command'],
					['Read', { path: '/PRIVATE_HOME/ghp_' + 'A'.repeat(36) }, 'Reading file'],
					['Read', {}, 'Reading file'],
					['Glob', { pattern: 'src/**/*.test.ts' }, 'Searching files for *.test.ts'],
					['Grep', { glob: '*.ts', pattern: 'PRIVATE_SEARCH' }, 'Searching files for *.ts'],
					['Grep', { pattern: 'PRIVATE_SEARCH' }, 'Searching files'],
					['Glob', { pattern: 'PRIVATE?token=abc&other=1' }, 'Searching files'],
					[
						'Bash',
						{ command: 'cat /PRIVATE_HOME/.codex/skills/research/SKILL.md' },
						'Reading skill research',
					],
					[
						'functions.exec_command',
						{ cmd: "sed -n '1,80p' /PRIVATE_HOME/src/main.ts" },
						'Reading file main.ts',
					],
					['functions.exec_command', { cmd: "rg --files -g '*.ts'" }, 'Searching files for *.ts'],
					[
						'functions.exec_command',
						{ cmd: "rg --files -g '*ghp_" + 'A'.repeat(36) + "'" },
						'Searching files',
					],
					['Bash', { command: 'cat --help' }, 'Running shell command'],
					['Bash', { command: 'head -n' }, 'Running shell command'],
					['Bash', { command: 'tail --version' }, 'Running shell command'],
					['Bash', { command: 'cat -- -notes.md' }, 'Reading file -notes.md'],
					['Bash', { command: "sed -n '1,80p' --help" }, 'Running shell command'],
					[
						'Bash',
						{ command: 'git status --short' },
						'Running shell command to inspect repository status',
					],
					[
						'Bash',
						{ command: 'npm run build:main' },
						'Running shell command to build the main process',
					],
					// A workspace's lint script may run ESLint, types, or another linter.
					['Bash', { command: 'npm run lint' }, 'Running shell command to run lint checks'],
					[
						'functions.exec',
						'await tools.exec_command({"cmd":"npm run lint"});',
						'Running shell command to run lint checks',
					],
					['Bash', { command: 'cat README.md; echo PRIVATE_DATA' }, 'Running shell command'],
					['Bash', { command: 'cat README.md | head' }, 'Running shell command'],
					['Bash', { command: 'cat $(PRIVATE_SUBSTITUTION)' }, 'Running shell command'],
					['Bash', { command: 'TOKEN=PRIVATE npm test' }, 'Running shell command'],
					[
						'Bash',
						{ command: 'curl https://private.invalid?token=PRIVATE' },
						'Running shell command',
					],
					['Bash', { command: 'cat README.md\necho PRIVATE_DATA' }, 'Running shell command'],
					[
						'functions.exec',
						'await tools.exec_command({"cmd":"cat /PRIVATE_HOME/.codex/skills/research/SKILL.md"});',
						'Reading skill research',
					],
					[
						'functions.exec',
						'await tools.exec_command({"cmd":"npm test"});',
						'Running shell command to run tests',
					],
					[
						'functions.exec',
						'await tools.exec_command({"cmd":"cat README.md"}); PRIVATE_CODE();',
						'Running shell command',
					],
					[
						'functions.exec',
						'await tools.exec_command({cmd: "PRIVATE_CODE"});',
						'Running shell command',
					],
					[
						'functions.exec',
						'await tools.exec_command({"cmd":"git status"}); await tools.exec_command({"cmd":"PRIVATE"});',
						'Running shell commands',
					],
					['Read', { path: '/PRIVATE_HOME/' + 'x'.repeat(81) + '.md' }, 'Reading file'],
				];
				const onProgress = vi.fn();
				const pending = spawnAgent(provider, '/p', 'hi', undefined, { onProgress });
				const lines =
					provider === 'codex'
						? [
								...cases.flatMap(([name, input], index) => [
									{
										type: 'response_item',
										payload: {
											type: 'function_call',
											name,
											call_id: `c${index}`,
											arguments: JSON.stringify(input),
										},
									},
									{
										type: 'response_item',
										payload: {
											type: 'function_call_output',
											call_id: `c${index}`,
											output: 'PRIVATE_OUTPUT',
										},
									},
								]),
								{ type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
							]
						: [
								{
									type: 'assistant',
									message: {
										content: cases.map(([name, input], index) => ({
											type: 'tool_use',
											id: `c${index}`,
											name,
											input,
										})),
									},
								},
								{
									type: 'user',
									message: {
										content: cases.map((_, index) => ({
											type: 'tool_result',
											tool_use_id: `c${index}`,
											content: 'PRIVATE_OUTPUT',
										})),
									},
								},
								{ type: 'result', result: 'done' },
							];
				await driveSpawnToCompletion(
					pending,
					0,
					lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
				);
				const events = onProgress.mock.calls
					.map(([event]) => event)
					.filter((event) => event.type === 'tool');
				for (const status of ['started', 'completed']) {
					expect(
						events.filter((event) => event.status === status).map((event) => event.summary)
					).toEqual(cases.map((entry) => entry[2]));
				}
				expect(JSON.stringify(events)).not.toMatch(/PRIVATE/);
				for (const event of events) expect(event.summary.length).toBeLessThanOrEqual(120);
			}
		);

		it('Claude spawn without any options still includes base stream-json flags', async () => {
			const p = spawnAgent('claude-code', '/p', 'hi');
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const { args } = spawnCall();
			expect(args).toContain('--print');
			expect(args).toContain('--verbose');
			expect(args).toContain('--output-format');
			expect(args).toContain('stream-json');
			expect(args).toContain('--dangerously-skip-permissions');
			// prompt is appended as positional after '--'
			const sep = args.indexOf('--');
			expect(sep).toBeGreaterThan(0);
			expect(args[sep + 1]).toBe('hi');
		});

		it('Claude read-only mode uses --permission-mode plan instead of --dangerously-skip-permissions', async () => {
			const p = spawnAgent('claude-code', '/p', 'hi', undefined, { readOnlyMode: true });
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const { args } = spawnCall();
			expect(args).toContain('--permission-mode');
			expect(args).toContain('plan');
			expect(args).not.toContain('--dangerously-skip-permissions');
		});

		it('Claude resumes existing agent session when agentSessionId is provided', async () => {
			const p = spawnAgent('claude-code', '/p', 'hi', 'agent-session-xyz');
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const { args } = spawnCall();
			expect(args).toContain('--resume');
			expect(args).toContain('agent-session-xyz');
			// no --session-id should be injected when resuming
			expect(args).not.toContain('--session-id');
		});

		it('Claude generates fresh --session-id when no agentSessionId is provided', async () => {
			const p = spawnAgent('claude-code', '/p', 'hi');
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const { args } = spawnCall();
			const idx = args.indexOf('--session-id');
			expect(idx).toBeGreaterThanOrEqual(0);
			expect(args[idx + 1]).toMatch(/^[0-9a-f-]{36}$/);
		});

		it('Codex spawn preserves working-dir flag and resume args', async () => {
			const p = spawnAgent('codex', '/working', 'hi', 'codex-thread-123');
			await driveSpawnToCompletion(p, 0, CODEX_INIT());

			const { args } = spawnCall();
			expect(args).toContain('exec');
			expect(args).toContain('--json');
			// Codex takes -C <dir> for working directory
			const c = args.indexOf('-C');
			expect(c).toBeGreaterThanOrEqual(0);
			expect(args[c + 1]).toBe('/working');
			// resume args are ['resume', '<id>']
			expect(args).toContain('resume');
			expect(args).toContain('codex-thread-123');

			// Ordering is load-bearing: `-C` is a ROOT-level global flag that MUST
			// precede the `exec` subcommand, which in turn precedes `resume <id>`.
			// Placing `-C` after `resume` makes Codex hard-fail with
			// "unexpected argument '-C' found", breaking Relay follow-up messages
			// to Codex agents (regression of #960). Enforce -C < exec < resume.
			const execIdx = args.indexOf('exec');
			const resumeIdx = args.indexOf('resume');
			expect(c).toBeLessThan(execIdx);
			expect(execIdx).toBeLessThan(resumeIdx);
		});

		it('Codex puts --add-dir before the resume subcommand', async () => {
			// `codex exec resume` has no `--add-dir`: a flag after `resume <id>`
			// belongs to that subcommand, so it answered "unexpected argument
			// '--add-dir' found" and exited 2. Every follow-up turn of an agent with
			// a writable Additional Directory died before it started.
			const p = spawnAgent('codex', '/working', 'hi', 'codex-thread-123', {
				additionalDirectories: [{ path: '/config', read: true, write: true }],
			});
			await driveSpawnToCompletion(p, 0, CODEX_INIT());

			const { args } = spawnCall();
			const addDirIdx = args.indexOf('--add-dir');
			expect(addDirIdx).toBeGreaterThanOrEqual(0);
			expect(args[addDirIdx + 1]).toBe('/config');
			expect(args.indexOf('exec')).toBeLessThan(addDirIdx);
			expect(addDirIdx).toBeLessThan(args.indexOf('resume'));
		});

		it('unsupported agent type returns a failure result', async () => {
			const result = await spawnAgent('terminal' as never, '/p', 'hi');
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/Unsupported agent type/);
		});
	});

	describe('spawnAgent: appendSystemPrompt', () => {
		beforeEach(() => {
			mockSpawn.mockReturnValue(mockChild);
		});

		it('passes the Maestro system prompt to Claude via --append-system-prompt (non-Windows)', async () => {
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
			try {
				const p = spawnAgent('claude-code', '/p', 'user msg', undefined, {
					appendSystemPrompt: 'maestro context here',
				});
				await driveSpawnToCompletion(p, 0, CLAUDE_OK());

				const { args } = spawnCall();
				const flagIdx = args.indexOf('--append-system-prompt');
				expect(flagIdx).toBeGreaterThanOrEqual(0);
				expect(args[flagIdx + 1]).toBe('maestro context here');
				// The flag must precede the '--' separator so it doesn't get
				// swallowed as part of the positional prompt.
				const sepIdx = args.indexOf('--');
				expect(flagIdx).toBeLessThan(sepIdx);
				expect(args[sepIdx + 1]).toBe('user msg');
			} finally {
				Object.defineProperty(process, 'platform', {
					value: originalPlatform,
					configurable: true,
				});
			}
		});

		it('uses --append-system-prompt-file with a temp file on Windows local execution', async () => {
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
			const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
			try {
				const p = spawnAgent('claude-code', 'C:\\proj', 'hi', undefined, {
					appendSystemPrompt: 'sysprompt',
				});
				await driveSpawnToCompletion(p, 0, CLAUDE_OK());

				const { args } = spawnCall();
				const fileFlagIdx = args.indexOf('--append-system-prompt-file');
				expect(fileFlagIdx).toBeGreaterThanOrEqual(0);
				// The arg after the flag should be a tmp-path with the maestro prefix
				expect(args[fileFlagIdx + 1]).toMatch(/maestro-sysprompt-/);
				// Inline flag must NOT also be emitted on the Windows local path
				expect(args.indexOf('--append-system-prompt')).toBe(-1);
				// And we must have written the temp file
				expect(writeSpy).toHaveBeenCalledWith(
					expect.stringMatching(/maestro-sysprompt-/),
					'sysprompt',
					'utf-8'
				);
			} finally {
				writeSpy.mockRestore();
				Object.defineProperty(process, 'platform', {
					value: originalPlatform,
					configurable: true,
				});
			}
		});

		it('sanitizes the session tag in the Windows temp-file path to block traversal', async () => {
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
			const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
			try {
				// A session id containing path separators / `..` would normally
				// let `path.join(os.tmpdir(), …)` walk upward and escape tmpdir.
				// We pass it through as the agentSessionId (which becomes the
				// sessionTag inside buildAppendSystemPromptArgs).
				const p = spawnAgent('claude-code', 'C:\\proj', 'hi', '../../../etc/passwd', {
					appendSystemPrompt: 'sysprompt',
				});
				await driveSpawnToCompletion(p, 0, CLAUDE_OK());

				const { args } = spawnCall();
				const fileFlagIdx = args.indexOf('--append-system-prompt-file');
				expect(fileFlagIdx).toBeGreaterThanOrEqual(0);
				const tempPath = args[fileFlagIdx + 1];
				// Sanitized path must not contain unescaped traversal tokens
				expect(tempPath).not.toMatch(/\.\.\//);
				expect(tempPath).not.toMatch(/\.\.\\/);
				// And the dangerous chars should have collapsed to safe ones
				expect(tempPath).toMatch(/maestro-sysprompt-[A-Za-z0-9_-]+-\d+\.txt$/);
			} finally {
				writeSpy.mockRestore();
				Object.defineProperty(process, 'platform', {
					value: originalPlatform,
					configurable: true,
				});
			}
		});

		it('uses inline --append-system-prompt on Windows when SSH is enabled (cmd is in a shell script)', async () => {
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
			mockWrapSpawnWithSsh.mockResolvedValue({
				command: 'ssh',
				args: ['remotehost', 'claude --append-system-prompt sysprompt -- hi'],
				cwd: '/home/user',
				customEnvVars: undefined,
				prompt: undefined,
				sshStdinScript: undefined,
				sshRemoteUsed: { id: 'r1', name: 'r1', host: 'remotehost' },
			});
			try {
				const p = spawnAgent('claude-code', '/p', 'hi', undefined, {
					appendSystemPrompt: 'sysprompt',
					sshRemoteConfig: { enabled: true, remoteId: 'r1' },
				});
				await driveSpawnToCompletion(p, 0, CLAUDE_OK());

				expect(mockWrapSpawnWithSsh).toHaveBeenCalled();
				const [wrapConfig] = mockWrapSpawnWithSsh.mock.calls[0] as [{ args: string[] }];
				const flagIdx = wrapConfig.args.indexOf('--append-system-prompt');
				expect(flagIdx).toBeGreaterThanOrEqual(0);
				expect(wrapConfig.args[flagIdx + 1]).toBe('sysprompt');
				expect(wrapConfig.args.indexOf('--append-system-prompt-file')).toBe(-1);
			} finally {
				Object.defineProperty(process, 'platform', {
					value: originalPlatform,
					configurable: true,
				});
			}
		});

		it('still injects the Maestro system prompt on resume (Claude reads it every turn)', async () => {
			// Pin the platform to a POSIX value so this exercises the inline
			// `--append-system-prompt` path deterministically. On Windows local
			// spawns the product instead writes the prompt to a temp file and
			// passes `--append-system-prompt-file` (see buildAppendSystemPromptArgs),
			// which is correct but a different arg shape. On Unix this override is
			// a no-op.
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
			try {
				const p = spawnAgent('claude-code', '/p', 'follow-up', 'session-abc', {
					appendSystemPrompt: 'maestro context',
				});
				await driveSpawnToCompletion(p, 0, CLAUDE_OK());

				const { args } = spawnCall();
				expect(args).toContain('--resume');
				expect(args).toContain('session-abc');
				const flagIdx = args.indexOf('--append-system-prompt');
				expect(flagIdx).toBeGreaterThanOrEqual(0);
				expect(args[flagIdx + 1]).toBe('maestro context');
			} finally {
				Object.defineProperty(process, 'platform', {
					value: originalPlatform,
					configurable: true,
				});
			}
		});

		it('Codex (no native --append-system-prompt support) embeds the system prompt in the first user turn', async () => {
			const p = spawnAgent('codex', '/p', 'do thing', undefined, {
				appendSystemPrompt: 'maestro ctx',
			});
			await driveSpawnToCompletion(p, 0, CODEX_INIT());

			const { args } = spawnCall();
			// codex uses `-- <prompt>` positional form
			const sepIdx = args.indexOf('--');
			expect(sepIdx).toBeGreaterThan(0);
			const positional = args[sepIdx + 1];
			expect(positional).toContain('maestro ctx');
			expect(positional).toContain('# User Request');
			expect(positional).toContain('do thing');
			// must NOT emit the native flag for agents that don't support it
			expect(args.indexOf('--append-system-prompt')).toBe(-1);
			expect(args.indexOf('--append-system-prompt-file')).toBe(-1);
		});

		it('Codex resume skips system-prompt embedding (already captured in transcript)', async () => {
			const p = spawnAgent('codex', '/p', 'do thing', 'codex-thread-xyz', {
				appendSystemPrompt: 'maestro ctx',
			});
			await driveSpawnToCompletion(p, 0, CODEX_INIT());

			const { args } = spawnCall();
			const sepIdx = args.indexOf('--');
			expect(sepIdx).toBeGreaterThan(0);
			const positional = args[sepIdx + 1];
			expect(positional).toBe('do thing');
			expect(positional).not.toContain('maestro ctx');
			expect(positional).not.toContain('# User Request');
		});

		it('Claude spawn without appendSystemPrompt does NOT add the flag (regression)', async () => {
			const p = spawnAgent('claude-code', '/p', 'hi');
			await driveSpawnToCompletion(p, 0, CLAUDE_OK());

			const { args } = spawnCall();
			expect(args.indexOf('--append-system-prompt')).toBe(-1);
			expect(args.indexOf('--append-system-prompt-file')).toBe(-1);
		});

		it('Codex spawn without appendSystemPrompt passes the raw user prompt unchanged (regression)', async () => {
			const p = spawnAgent('codex', '/p', 'just the user message');
			await driveSpawnToCompletion(p, 0, CODEX_INIT());

			const { args } = spawnCall();
			const sepIdx = args.indexOf('--');
			expect(sepIdx).toBeGreaterThan(0);
			expect(args[sepIdx + 1]).toBe('just the user message');
		});
	});

	// Headless Grok turns on the fake child above, fed the
	// streaming-json record shapes captured from real grok (see the parser
	// fixtures in grok-output-parser.test.ts). Each case is one task turn as the
	// Auto Run engine sees it: success only on a native `end` record.
	describe('spawnAgent: Grok headless automation records', () => {
		isolateAgentEnv(['GROK_HOME', 'GROK_AUTH', 'GROK_AUTH_PATH']);
		const ACCOUNT = { GROK_HOME: '/accounts/grok-selected' };
		const line = (record: Record<string, unknown>) => JSON.stringify(record) + '\n';
		const text = (data: string) => line({ type: 'text', data });
		const end = (sessionId: string) => line({ type: 'end', stopReason: 'EndTurn', sessionId });

		beforeEach(() => {
			mockSpawn.mockReturnValue(mockChild);
			vi.spyOn(fs, 'openSync').mockReturnValue(73);
			vi.spyOn(fs, 'fstatSync').mockReturnValue({ dev: 1, ino: 73 } as fs.Stats);
			vi.spyOn(fs, 'lstatSync').mockReturnValue({ dev: 1, ino: 73 } as fs.Stats);
			vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {});
			vi.spyOn(fs, 'closeSync').mockImplementation(() => {});
			vi.mocked(fs.writeFileSync).mockImplementation(() => {});
		});

		/** One Grok process: wait for the spawn, write stdout/stderr, exit. */
		async function grokTurn(
			pending: Promise<AgentResult>,
			{ stdout = '', stderr = '', code = 0 as number | null, calls = 1 } = {}
		): Promise<AgentResult> {
			await waitForSpawnCall(calls);
			if (stdout) mockStdout.emit('data', stdout);
			if (stderr) mockStderr.emit('data', stderr);
			await yieldTick();
			mockChild.emit('close', code);
			return pending;
		}

		it('runs two task turns, the second resuming the first, with model, effort and account on both', async () => {
			const options = {
				customModel: 'grok-code-fast-1',
				customEffort: 'high',
				customEnvVars: ACCOUNT,
			};
			const first = await grokTurn(spawnAgent('grok', '/project', 'task one', undefined, options), {
				stdout:
					line({ type: 'thought', data: 'planning' }) +
					text('one ') +
					text('done') +
					end('grok-native-1'),
			});
			expect(first).toMatchObject({
				success: true,
				outcome: 'completed',
				response: 'one done',
				agentSessionId: 'grok-native-1',
			});
			// Grok reports no usage or cost: unknown stays unknown.
			expect(first.usageStats).toBeUndefined();

			const second = await grokTurn(
				spawnAgent('grok', '/project', 'task two', first.agentSessionId, options),
				// The final record without a trailing newline is still read.
				{ stdout: text('two done') + end('grok-native-1').trimEnd(), calls: 2 }
			);
			expect(second).toMatchObject({
				success: true,
				response: 'two done',
				agentSessionId: 'grok-native-1',
			});

			expect(mockSpawn).toHaveBeenCalledTimes(2);
			mockSpawn.mock.calls.forEach(([, args, spawnOptions], index) => {
				expect(args[args.indexOf('-m') + 1]).toBe('grok-code-fast-1');
				expect(args.filter((a: string) => a === '--reasoning-effort')).toHaveLength(1);
				expect(args[args.indexOf('--reasoning-effort') + 1]).toBe('high');
				expect(args.includes('--resume')).toBe(index === 1);
				expect(spawnOptions.env.GROK_HOME).toBe('/accounts/grok-selected');
			});
			const resumed = mockSpawn.mock.calls[1][1] as string[];
			expect(resumed[resumed.indexOf('--resume') + 1]).toBe('grok-native-1');
			// Options are read, never rewritten.
			expect(options.customEnvVars).toEqual(ACCOUNT);
		});

		it.each([
			['an empty stdout', '', /native terminal record/],
			[
				'a stream cut inside its last record',
				text('partial ') + '{"type":"text","da',
				/malformed native/,
			],
			['a malformed final line', text('partial') + '{not json}\n', /malformed native/],
			[
				'thoughts and text with no end record',
				line({ type: 'thought', data: 'hmm' }) + text('half'),
				/native terminal record|incomplete/i,
			],
		])(
			'fails a clean exit with %s instead of completing the task',
			async (_label, stdout, failure) => {
				const result = await grokTurn(spawnAgent('grok', '/project', 'task'), { stdout });
				expect(result.success).toBe(false);
				expect(result.outcome).not.toMatch(/^completed/);
				expect(result.error).toMatch(failure);
				expect(result.response ?? '').not.toMatch(/partial|half/);
				expect(result.agentError).toBeUndefined();
				expect(result.agentSessionId).toBeUndefined();
			}
		);

		it('fails a partial answer that exits non-zero with no end record', async () => {
			const result = await grokTurn(spawnAgent('grok', '/project', 'task'), {
				stdout: text('I started the'),
				stderr: 'worker exited unexpectedly\n',
				code: 1,
			});
			expect(result.success).toBe(false);
			expect(result.response ?? '').not.toBe('I started the');
			expect(result.agentError).toBeUndefined();
		});

		it('fails an unclassified nonzero exit without inventing a category', async () => {
			const result = await grokTurn(spawnAgent('grok', '/project', 'task'), {
				stderr: 'thread main panicked at src/run.rs:12\n',
				code: 101,
			});
			expect(result.success).toBe(false);
			expect(result.agentError).toBeUndefined();
			expect(result.error).toBeTruthy();
		});

		it.each([
			[
				'an in-band auth error on exit 0',
				{
					stdout: line({ type: 'error', message: 'Not authenticated. Run grok login to sign in.' }),
				},
				'auth_expired',
				'Not authenticated',
			],
			[
				'a stderr-only grok login hint on exit 1',
				{ stderr: 'Error: please run `grok login` first\n', code: 1 },
				'auth_expired',
				null,
			],
			[
				'an in-band rate limit on exit 1',
				{
					stdout: line({ type: 'error', message: '429 Too Many Requests: rate limit exceeded' }),
					stderr: 'Error: 429 Too Many Requests: rate limit exceeded\n',
					code: 1,
				},
				'rate_limited',
				'429 Too Many Requests: rate limit exceeded',
			],
		] as const)(
			'classifies %s for the Auto Run pause rules',
			async (_label, records, type, providerWords) => {
				const result = await grokTurn(
					spawnAgent('grok', '/project', 'task', undefined, { customEnvVars: ACCOUNT }),
					records
				);
				expect(result.success).toBe(false);
				expect(result.agentError?.type).toBe(type);
				// The canned, actionable message leads; the provider's words are kept.
				expect(result.error?.startsWith(result.agentError!.message)).toBe(true);
				if (providerWords) expect(result.error).toContain(providerWords);
				expect(spawnCall().options.env.GROK_HOME).toBe('/accounts/grok-selected');
			}
		);

		it('reports a cancelled Grok turn as interrupted and stops the child', async () => {
			const controller = new AbortController();
			const pending = spawnAgent('grok', '/project', 'long task', undefined, {
				signal: controller.signal,
			});
			await waitForSpawnCall();
			mockStdout.emit('data', text('working on it'));
			controller.abort();
			await yieldTick();
			mockChild.emit('close', null, 'SIGTERM');
			const result = await pending;
			expect(result).toMatchObject({ success: false, outcome: 'interrupted' });
			expect(result.agentError).toBeUndefined();
			expect(result.response ?? '').not.toBe('working on it');
			expect(mockKill).toHaveBeenCalled();
		});

		// The CLI consumer's result state for sanitized records, each
		// stdout chunk a separate pipe read. Synthetic records, not native qualification.
		async function grokChunks(
			pending: Promise<AgentResult>,
			chunks: string[],
			close: { code?: number | null; signal?: NodeJS.Signals } = {}
		): Promise<AgentResult> {
			await waitForSpawnCall();
			for (const chunk of chunks) {
				mockStdout.emit('data', Buffer.from(chunk));
				await yieldTick();
			}
			mockChild.emit('close', close.code === undefined ? 0 : close.code, close.signal);
			return pending;
		}

		it('returns only the answer of a long fragmented stream, never thought or tool output', async () => {
			const stream = grokSyntheticStream(GROK_SYNTHETIC_ROUNDS);
			const result = await grokChunks(
				spawnAgent('grok', '/project', 'task'),
				rechunk(stream.lines, 4096)
			);
			expect(result).toMatchObject({
				success: true,
				outcome: 'completed',
				agentSessionId: GROK_SYNTHETIC_SESSION_ID,
			});
			expect(result.response).toBe(stream.answer);
			expect(result.response).not.toMatch(/Step \d|contents \d/);
		});

		it('hands a long input to the private prompt file, never argv or stdin', async () => {
			const longInput = 'L'.repeat(300_000);
			const result = await grokChunks(spawnAgent('grok', '/project', longInput), [
				text('ok') + end('grok-long'),
			]);
			expect(result).toMatchObject({ success: true, agentSessionId: 'grok-long' });
			const { args } = spawnCall();
			expect(args.join(' ')).not.toContain('LLLL');
			expect(mockStdin.write).not.toHaveBeenCalled();
			expect(fs.writeFileSync).toHaveBeenCalledExactlyOnceWith(
				73,
				JSON.stringify({ type: 'acp', content: [{ type: 'text', text: longInput }] }),
				'utf8'
			);
		});

		it('learns a late native session id from an end record split across reads', async () => {
			const result = await grokChunks(spawnAgent('grok', '/project', 'task'), [
				text('a'),
				text('b') + '{"type":"end","stopReason":"EndTurn","sess',
				'ionId":"grok-late"}\n',
			]);
			expect(result).toMatchObject({
				success: true,
				outcome: 'completed',
				response: 'ab',
				agentSessionId: 'grok-late',
			});
		});

		it('fails a malformed line between valid records, keeping the native id for resume', async () => {
			const result = await grokChunks(spawnAgent('grok', '/project', 'task'), [
				text('a ') + '{not json}\n' + text('b') + end('grok-malformed'),
			]);
			expect(result.success).toBe(false);
			expect(result.outcome).toBe('crashed');
			expect(result.error).toMatch(/malformed/);
			expect(result.response ?? '').toBe('');
			expect(result.agentSessionId).toBe('grok-malformed');
		});

		it('returns an oversized record whole and once', async () => {
			const oversized = 'x'.repeat(2 * 1024 * 1024);
			const result = await grokChunks(spawnAgent('grok', '/project', 'task'), [
				text(oversized) + text('tail') + end('grok-oversized'),
			]);
			expect(result).toMatchObject({ success: true, agentSessionId: 'grok-oversized' });
			expect(result.response).toBe(oversized + 'tail');
		});

		it('completes exactly once on a duplicated end record and a repeated close', async () => {
			const pending = spawnAgent('grok', '/project', 'task');
			const result = await grokChunks(pending, [text('once') + end('grok-dup') + end('grok-dup')]);
			mockChild.emit('close', 1);
			await yieldTick();
			expect(result).toMatchObject({
				success: true,
				outcome: 'completed',
				response: 'once',
				agentSessionId: 'grok-dup',
			});
			expect(await pending).toBe(result);
			expect(mockSpawn).toHaveBeenCalledTimes(1);
		});

		it('reads a forced process loss nobody asked for as a crash, never an interrupt', async () => {
			const result = await grokChunks(
				spawnAgent('grok', '/project', 'task'),
				[line({ type: 'thought', data: 'planning' }) + text('I started the')],
				{ code: null, signal: 'SIGKILL' }
			);
			expect(result.success).toBe(false);
			expect(result.outcome).toBe('crashed');
			expect(result.error).toMatch(/without a successful terminal record/);
			expect(result.response ?? '').toBe('');
			expect(result.agentSessionId).toBeUndefined();
			expect(mockKill).not.toHaveBeenCalled();
		});

		it('follows a queued resume whose end record reports a rotated native id', async () => {
			const result = await grokChunks(spawnAgent('grok', '/project', 'next task', 'grok-old'), [
				text('continued') + end('grok-new'),
			]);
			const { args } = spawnCall();
			expect(args[args.indexOf('--resume') + 1]).toBe('grok-old');
			expect(result).toMatchObject({
				success: true,
				response: 'continued',
				agentSessionId: 'grok-new',
			});
		});
	});

	// Grok launch composition: directory grants (refused before any artifact
	// or spawn, no native mechanism) and the opt-in prompt-file handoff, local
	// and over SSH.
	describe('spawnAgent: Grok launch composition', () => {
		beforeEach(() => {
			mockSpawn.mockReturnValue(mockChild);
		});

		describe('Grok directory-grant launch composition', () => {
			isolateAgentEnv(['GROK_HOME', 'GROK_AUTH', 'GROK_AUTH_PATH']);
			const read = { path: '/private/read λ', read: true, write: false };
			const write = { path: '/private/write λ', read: false, write: true };
			const unsupported =
				'Grok CLI additional-directory read and write grants have no qualified native mechanism. Remove the grants to run with the selected working directory.';
			const readonly = "Grok CLI writable directory grants exceed this launch's read-only mode.";
			const customConflict =
				'Grok CLI has no qualified --add-dir argument for additional-directory grants.';
			beforeEach(() => {
				vi.spyOn(fs, 'openSync').mockReturnValue(73);
				vi.spyOn(fs, 'fstatSync').mockReturnValue({ dev: 1, ino: 73 } as fs.Stats);
				vi.spyOn(fs, 'lstatSync').mockReturnValue({ dev: 1, ino: 73 } as fs.Stats);
				vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {});
				vi.spyOn(fs, 'closeSync').mockImplementation(() => {});
				vi.mocked(fs.writeFileSync).mockImplementation(() => {});
			});

			describe.each([false, true])('SSH=%s', (remote) => {
				describe.each([undefined, 'selected-resume'])('resume=%s', (session) => {
					it.each([
						['read', [read], false, undefined, unsupported],
						['write', [write], false, undefined, unsupported],
						['mixed', [read, write], false, undefined, unsupported],
						['readonly write', [write], true, undefined, readonly],
						['readonly read', [read], true, undefined, unsupported],
						['custom separate', [], false, '--add-dir "/private/custom λ"', customConflict],
						['custom equals', [], false, '--add-dir=/private/custom', customConflict],
					] as const)(
						'refuses %s before artifacts or spawn',
						async (_label, dirs, readOnlyMode, customArgs, error) => {
							const result = await spawnAgent(
								'grok',
								'/selected/project',
								'private-user-content',
								session,
								{
									additionalDirectories: [...dirs],
									readOnlyMode,
									customArgs,
									customEnvVars: { GROK_HOME: '/account/selected' },
									sshRemoteConfig: remote ? { enabled: true, remoteId: 'r1' } : undefined,
								}
							);
							expect(result).toMatchObject({ success: false, error });
							expect(JSON.stringify(result)).not.toMatch(
								/private-user-content|\/private\/|SSH|ssh-unresolved/
							);
							expect(fs.openSync).not.toHaveBeenCalled();
							expect(fs.writeFileSync).not.toHaveBeenCalled();
							expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
							expect(mockSpawn).not.toHaveBeenCalled();
							expect(mockStdin.write).not.toHaveBeenCalled();
						}
					);

					it.each([
						{ additionalDirectories: [] },
						{
							additionalDirectories: [
								{ path: ' ', read: true, write: true },
								read,
								{ ...read, read: false },
							],
						},
					])(
						'runs empty/inert grant case %# with selected identity',
						async ({ additionalDirectories }) => {
							if (remote)
								mockWrapSpawnWithSsh.mockImplementation(async (_config, ssh, store) => {
									expect(ssh.remoteId).toBe('r1');
									expect(store.getSshRemotes()[0].host).toBe('remotehost');
									return {
										command: 'ssh',
										args: ['remotehost', ...remoteSignal.SSH_STDIN_REMOTE_SHELL],
										cwd: '/local',
										sshStdinScript: 'exec grok --prompt-file /synthetic-owned-file',
										sshRemoteUsed: { id: 'r1', name: 'r1', host: 'remotehost' },
									};
								});
							const result = await driveSpawnToCompletion(
								spawnAgent('grok', '/selected/project', 'hello', session, {
									additionalDirectories,
									customEnvVars: { GROK_HOME: '/account/selected' },
									sshRemoteConfig: remote ? { enabled: true, remoteId: 'r1' } : undefined,
								}),
								0,
								'{"type":"text","data":"done"}\n{"type":"end","stopReason":"EndTurn","sessionId":"selected-resume"}\n'
							);
							expect(result.success).toBe(true);
							const wrapped = mockWrapSpawnWithSsh.mock.calls[0]?.[0];
							const args = remote ? wrapped.args : spawnCall().args;
							expect(args).toContain('--prompt-file');
							expect(args).not.toContain('--cwd');
							expect(args).not.toContain('--add-dir');
							expect(args.join(' ')).not.toContain('/private/');
							if (session) expect(args).toEqual(expect.arrayContaining(['--resume', session]));
							else expect(args).not.toContain('--resume');
							if (remote)
								expect(wrapped).toMatchObject({
									cwd: '/selected/project',
									customEnvVars: { GROK_HOME: '/account/selected' },
								});
							else
								expect(mockSpawn.mock.calls[0][2]).toMatchObject({
									cwd: '/selected/project',
									env: { GROK_HOME: '/account/selected' },
								});
							expect(mockSpawn).toHaveBeenCalledTimes(1);
						}
					);
				});
			});

			it.each(['claude-code', 'codex'] as const)(
				'retains the %s native grant builder',
				async (provider) => {
					const result = await driveSpawnToCompletion(
						spawnAgent(provider, '/selected/project', 'hello', undefined, {
							additionalDirectories: [read, write],
						}),
						0,
						provider === 'claude-code'
							? CLAUDE_OK()
							: JSON.stringify({
									type: 'item.completed',
									item: { type: 'agent_message', text: 'hi' },
								}) + '\n'
					);
					expect(result.success).toBe(true);
					const { args } = spawnCall();
					expect(args).toEqual(expect.arrayContaining(['--add-dir', write.path]));
					if (provider === 'claude-code') expect(args).toContain(read.path);
					else expect(args).not.toContain(read.path);
				}
			);
		});

		describe('opt-in Grok prompt artifacts', () => {
			const grok = getAgentDefinition('grok')!;
			const original = { promptFile: grok.promptFile, promptFileArgs: grok.promptFileArgs };
			isolateAgentEnv(['GROK_HOME', 'GROK_AUTH', 'GROK_AUTH_PATH']);
			beforeEach(() => {
				// Opt in only this fixture; native provider activation has its own task.
				grok.promptFile = { format: 'acp-json', exclusivePromptFlags: ['-p', '--prompt-file'] };
				grok.promptFileArgs = (file) => ['--prompt-file', file];
				vi.spyOn(fs, 'openSync').mockReturnValue(73);
				vi.spyOn(fs, 'fstatSync').mockReturnValue({ dev: 1, ino: 73 } as fs.Stats);
				vi.spyOn(fs, 'lstatSync').mockReturnValue({ dev: 1, ino: 73 } as fs.Stats);
				vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {});
				vi.spyOn(fs, 'closeSync').mockImplementation(() => {});
				vi.mocked(fs.writeFileSync).mockImplementation(() => {});
			});
			afterEach(() => {
				Object.assign(grok, original);
			});

			describe.each([false, true])('host handoff (SSH=%s)', (remote) => {
				it.each([
					['', undefined, undefined, 0],
					['  café\n\t末尾  ', 'private rules', undefined, 0],
					['large λ\n'.repeat(8192), 'private rules', undefined, 1],
					['resume exactly\n', 'already delivered rules', 'resume-id', 0],
				] as const)(
					'preserves prompt bytes and exit outcome for case %#',
					async (prompt, rules, session, code) => {
						if (remote) {
							mockWrapSpawnWithSsh.mockImplementation(async (_config, _ssh, store) => {
								mockReadSshRemotes.mockReturnValue([{ id: 'r1', host: 'replacement-host' }]);
								expect(store.getSshRemotes()[0].host).toBe('remotehost');
								return {
									command: 'ssh',
									args: ['remotehost', ...remoteSignal.SSH_STDIN_REMOTE_SHELL],
									cwd: '/local',
									sshStdinScript: 'exec grok --prompt-file /synthetic-owned-file',
									sshRemoteUsed: { id: 'r1', name: 'r1', host: 'remotehost' },
								};
							});
						}
						const result = await driveSpawnToCompletion(
							spawnAgent('grok', '/project', prompt, session, {
								appendSystemPrompt: rules,
								customModel: 'fixture-model',
								customEnvVars: { GROK_HOME: '/account/selected' },
								sshRemoteConfig: remote ? { enabled: true, remoteId: 'r1' } : undefined,
							}),
							code,
							'{"type":"text","data":"done"}\n{"type":"end","stopReason":"EndTurn","sessionId":"fixture-session"}\n'
						);
						expect(result).toMatchObject({
							success: true,
							response: 'done',
							agentSessionId: 'fixture-session',
							outcome: code === 0 ? 'completed' : 'completed-with-warning',
						});
						const composed = rules && !session ? embedSystemPromptInPrompt(rules, prompt) : prompt;
						const content = JSON.stringify({
							type: 'acp',
							content: [{ type: 'text', text: composed }],
						});
						const wrapped = mockWrapSpawnWithSsh.mock.calls[0]?.[0];
						const args = remote ? wrapped.args : spawnCall().args;
						expect(args).toEqual(expect.arrayContaining(['-m', 'fixture-model', '--prompt-file']));
						expect(args).not.toContain('--cwd');
						expect(args).not.toContain('-p');
						expect(args).not.toContain(composed);
						if (session) expect(args).toEqual(expect.arrayContaining(['--resume', session]));
						if (remote) {
							expect(wrapped).toMatchObject({
								command: 'grok',
								agentBinaryName: 'grok',
								cwd: '/project',
								prompt: undefined,
								customEnvVars: { GROK_HOME: '/account/selected' },
								promptArtifact: {
									owner: 'remote',
									sshRemoteId: 'r1',
									content,
									encoding: 'utf8',
									flag: 'wx',
									mode: 0o600,
									cleanup: 'turn',
								},
							});
							expect(args[args.indexOf('--prompt-file') + 1]).toBe(wrapped.promptArtifact.path);
							expect(fs.openSync).not.toHaveBeenCalled();
							expect(fs.writeFileSync).not.toHaveBeenCalled();
							expect(mockStdin.write).toHaveBeenCalledTimes(1);
							expect(mockStdin.write.mock.calls[0][0]).toContain('exec grok --prompt-file');
							expect(mockStdin.write.mock.calls[0][0]).not.toContain(content);
						} else {
							const file = args[args.indexOf('--prompt-file') + 1];
							expect(fs.openSync).toHaveBeenCalledExactlyOnceWith(file, 'wx', 0o600);
							expect(fs.writeFileSync).toHaveBeenCalledExactlyOnceWith(73, content, 'utf8');
							expect(fs.unlinkSync).toHaveBeenCalledExactlyOnceWith(file);
							expect(fs.closeSync).toHaveBeenCalledExactlyOnceWith(73);
							expect(spawnCall().options).toMatchObject({ cwd: '/project' });
							expect(spawnCall().options.env.GROK_HOME).toBe('/account/selected');
							expect(mockStdin.write).not.toHaveBeenCalled();
						}
						expect(mockSpawn).toHaveBeenCalledTimes(1);
					}
				);

				it('refuses competing sources without preparation or a text retry', async () => {
					const result = await spawnAgent('grok', '/project', 'private-user-content', undefined, {
						customArgs: '--prompt-file=/private/conflict.json',
						sshRemoteConfig: remote ? { enabled: true, remoteId: 'r1' } : undefined,
					});
					expect(result.success).toBe(false);
					expect(result.error).toContain('conflicts with another prompt source');
					expect(JSON.stringify(result)).not.toMatch(/private-user-content|conflict.json/);
					expect(mockSpawn).not.toHaveBeenCalled();
					expect(fs.openSync).not.toHaveBeenCalled();
					expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
				});
			});

			it.each(['write', 'cancel'] as const)(
				'cleans a partial local preparation on %s',
				async (failure) => {
					const controller = new AbortController();
					vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
						if (failure === 'write') throw new Error('/private/artifact.json private-user-content');
						if (failure === 'cancel') controller.abort();
					});
					const result = await spawnAgent('grok', '/project', 'private-user-content', undefined, {
						signal: controller.signal,
					});
					expect(result.success).toBe(false);
					if (failure === 'cancel') expect(result.outcome).toBe('interrupted');
					expect(JSON.stringify(result)).not.toMatch(/private-user-content|artifact.json/);
					expect(fs.unlinkSync).toHaveBeenCalledExactlyOnceWith(
						vi.mocked(fs.openSync).mock.calls[0][0]
					);
					expect(fs.closeSync).toHaveBeenCalledExactlyOnceWith(73);
					expect(mockSpawn).not.toHaveBeenCalled();
					expect(mockStdin.write).not.toHaveBeenCalled();
				}
			);

			it('refuses failed SSH preparation without a local artifact or fallback', async () => {
				mockWrapSpawnWithSsh.mockRejectedValue(
					new Error('/private/artifact.json private-user-content')
				);
				const result = await spawnAgent('grok', '/project', 'private-user-content', undefined, {
					sshRemoteConfig: { enabled: true, remoteId: 'r1' },
				});
				expect(result.error).toBe('Remote prompt preparation unavailable.');
				expect(mockWrapSpawnWithSsh).toHaveBeenCalledTimes(1);
				expect(mockSpawn).not.toHaveBeenCalled();
				expect(fs.openSync).not.toHaveBeenCalled();
				expect(remoteSignal.signalRemoteAgent).not.toHaveBeenCalled();
			});
		});
	});

	describe('spawnAgent: long prompt file delivery (Windows, omp)', () => {
		const withPlatform = async (platform: string, fn: () => Promise<void>) => {
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: platform, configurable: true });
			const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
			try {
				await fn();
			} finally {
				writeSpy.mockRestore();
				Object.defineProperty(process, 'platform', {
					value: originalPlatform,
					configurable: true,
				});
			}
		};
		// omp has no native system-prompt flag, so the embedded instructions
		// ride in the user message; a Pianola-sized instruction block alone
		// exceeded CreateProcess's argv cap and failed the spawn (ENAMETOOLONG).
		const longSystemPrompt = 'x'.repeat(30_000);

		it('removes the prompt file on close before the fallback timer, only once', async () => {
			await withPlatform('win32', async () => {
				const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => undefined);
				const p = spawnAgent('omp', 'C:\\proj', 'user msg', undefined, {
					appendSystemPrompt: longSystemPrompt,
				});
				await driveSpawnToCompletion(p, 0);
				const file = (fs.writeFileSync as Mock).mock.calls[0][0];
				expect(unlink).toHaveBeenCalledExactlyOnceWith(file);
				mockChild.emit('close', 0);
				expect(unlink).toHaveBeenCalledTimes(1);
			});
		});

		it('cleans the prompt file on an asynchronous spawn error before close', async () => {
			await withPlatform('win32', async () => {
				const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => undefined);
				const p = spawnAgent('omp', 'C:\\proj', 'task', undefined, {
					appendSystemPrompt: longSystemPrompt,
				});
				await waitForSpawnCall();
				mockChild.emit('error', new Error('Spawn failed'));
				expect((await p).success).toBe(false);
				expect(unlink).toHaveBeenCalledExactlyOnceWith((fs.writeFileSync as Mock).mock.calls[0][0]);
				mockChild.emit('close', -1);
				expect(unlink).toHaveBeenCalledTimes(1);
			});
		});

		it('cleans the prompt file when spawn throws synchronously', async () => {
			await withPlatform('win32', async () => {
				const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => undefined);
				mockSpawn.mockImplementationOnce(() => {
					throw new Error('Invalid argument');
				});
				await expect(
					spawnAgent('omp', 'C:\\proj', 'task', undefined, {
						appendSystemPrompt: longSystemPrompt,
					})
				).rejects.toThrow('Invalid argument');
				expect(unlink).toHaveBeenCalledExactlyOnceWith((fs.writeFileSync as Mock).mock.calls[0][0]);
			});
		});

		it('delivers oversized prompts over stdin for agents without file-delivery support', async () => {
			await withPlatform('win32', async () => {
				const p = spawnAgent('codex', 'C:\\proj', 'task', undefined, {
					appendSystemPrompt: longSystemPrompt,
				});
				await driveSpawnToCompletion(p, 0, CODEX_INIT());
				expect(spawnCall().args.join(' ')).not.toContain(longSystemPrompt);
				expect(mockChild.stdin.write).toHaveBeenCalledWith(
					expect.stringContaining(longSystemPrompt),
					expect.any(Function)
				);
				expect(fs.writeFileSync).not.toHaveBeenCalled();
			});
		});

		it('does not create local prompt files for an SSH omp turn', async () => {
			await withPlatform('win32', async () => {
				mockWrapSpawnWithSsh.mockResolvedValue({
					command: 'ssh',
					args: ['remotehost', 'omp'],
					cwd: '/home/user',
					sshRemoteUsed: { id: 'r1', name: 'r1', host: 'remotehost' },
				});
				const p = spawnAgent('omp', '/p', 'task', undefined, {
					appendSystemPrompt: longSystemPrompt,
					sshRemoteConfig: { enabled: true, remoteId: 'r1' },
				});
				await driveSpawnToCompletion(p, 0);
				expect(mockWrapSpawnWithSsh.mock.calls[0][0].prompt).toContain(longSystemPrompt);
				expect(fs.writeFileSync).not.toHaveBeenCalled();
			});
		});

		beforeEach(() => {
			mockSpawn.mockReturnValue(mockChild);
		});

		it('delivers an over-limit prompt through a temp file via omp @path on Windows', async () => {
			await withPlatform('win32', async () => {
				const p = spawnAgent('omp', 'C:\\proj', 'user msg', undefined, {
					appendSystemPrompt: longSystemPrompt,
				});
				await driveSpawnToCompletion(p, 0);

				const { args } = spawnCall();
				const fileArg = args.find((a) => /^@.*maestro-prompt-/.test(a));
				expect(fileArg).toBeDefined();
				expect(args.at(-1)).toBe(fileArg);
				expect(args[args.indexOf(fileArg!) - 1]).not.toBe('--');
				expect(args.some((a) => a.includes('user msg'))).toBe(false);
				expect(fs.writeFileSync).toHaveBeenCalledWith(
					expect.stringMatching(/maestro-prompt-/),
					expect.stringContaining('user msg'),
					expect.objectContaining({ encoding: 'utf-8' })
				);
			});
		});

		it('creates distinct exclusive prompt files for turns started in the same millisecond', async () => {
			await withPlatform('win32', async () => {
				vi.spyOn(Date, 'now').mockReturnValue(123456);
				const first = spawnAgent('omp', 'C:\\proj', 'first', undefined, {
					appendSystemPrompt: longSystemPrompt,
				});
				await driveSpawnToCompletion(first, 0);
				const firstFile = (fs.writeFileSync as Mock).mock.calls[0][0];
				const second = spawnAgent('omp', 'C:\\proj', 'second', undefined, {
					appendSystemPrompt: longSystemPrompt,
				});
				await driveSpawnToCompletion(second, 0);
				const writes = (fs.writeFileSync as Mock).mock.calls;
				expect(writes[1][0]).not.toBe(firstFile);
				for (const call of writes) {
					expect(call[2]).toEqual({ encoding: 'utf-8', mode: 0o600, flag: 'wx' });
				}
			});
		});

		it('retries a colliding prompt file without reverting to oversized argv', async () => {
			await withPlatform('win32', async () => {
				vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
					throw Object.assign(new Error('exists'), { code: 'EEXIST' });
				});
				const p = spawnAgent('omp', 'C:\\proj', 'user msg', undefined, {
					appendSystemPrompt: longSystemPrompt,
				});
				await driveSpawnToCompletion(p, 0);
				const writes = (fs.writeFileSync as Mock).mock.calls;
				expect(writes).toHaveLength(2);
				expect(writes[1][0]).not.toBe(writes[0][0]);
				expect(spawnCall().args).toContain('@' + writes[1][0]);
				expect(writes[1][2]).toEqual({ encoding: 'utf-8', mode: 0o600, flag: 'wx' });
			});
		});

		it('keeps a short prompt inline on Windows', async () => {
			await withPlatform('win32', async () => {
				const p = spawnAgent('omp', 'C:\\proj', 'short task');
				await driveSpawnToCompletion(p, 0);

				const { args } = spawnCall();
				expect(args[args.length - 1]).toBe('short task');
				expect(fs.writeFileSync).not.toHaveBeenCalled();
			});
		});

		it('keeps an over-limit prompt inline off Windows', async () => {
			await withPlatform('linux', async () => {
				const p = spawnAgent('omp', '/proj', 'user msg', undefined, {
					appendSystemPrompt: longSystemPrompt,
				});
				await driveSpawnToCompletion(p, 0);

				const { args } = spawnCall();
				expect(args[args.length - 1]).toContain('user msg');
				expect(fs.writeFileSync).not.toHaveBeenCalled();
			});
		});
	});
});
