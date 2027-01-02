import {
	describe,
	it,
	expect,
	vi,
	beforeAll,
	beforeEach,
	afterEach,
	type MockInstance,
} from 'vitest';
import {
	AgentDetector,
	AgentConfig,
	AgentConfigOption,
	AgentCapabilities,
	getAgentIds,
} from '../../../main/agents';

// Mock dependencies
vi.mock('../../../shared/maestro-lib/launch/exec-file', () => ({
	execFileNoThrow: vi.fn(),
}));

vi.mock('../../../main/agents/opencode-config', async () => {
	const actual = await vi.importActual<typeof import('../../../main/agents/opencode-config')>(
		'../../../main/agents/opencode-config'
	);
	return {
		...actual,
		discoverModelsFromLocalConfigs: vi.fn().mockResolvedValue([]),
	};
});

// Spy on the omp catalog prime at the module boundary so the detector's
// detection-time warm-up is observable without firing the real `omp models
// --json` fetch. Keep every other export real (setOmpModelCatalog and
// computeOmpCatalogKey are used by the discoverModels path and by the
// default-identity key assertion below).
vi.mock('../../../main/agents/omp-model-catalog', async () => {
	const actual = await vi.importActual<typeof import('../../../main/agents/omp-model-catalog')>(
		'../../../main/agents/omp-model-catalog'
	);
	return {
		...actual,
		primeOmpModelCatalog: vi.fn().mockResolvedValue(undefined),
	};
});

// Make readFileSync mockable for ESM - vi.spyOn on ESM namespace fails
// Also mock fs.promises.access to prevent real filesystem probing
const { _readFileSync, _readdirSync, _fsAccess } = vi.hoisted(() => ({
	_readFileSync: vi.fn(),
	// Claude Code model discovery lists ~/.claude/cache/model-catalog. Mock it so
	// the suite never reads the developer's real catalog.
	_readdirSync: vi.fn(() => {
		throw new Error('ENOENT: no such file or directory');
	}),
	_fsAccess: vi.fn().mockRejectedValue(new Error('ENOENT: no such file or directory')),
}));
vi.mock('fs', async () => {
	// Import the real fs module directly (not via importOriginal which returns a proxy)
	const actual = await import('node:fs');
	// Copy all exports into a plain object so vitest can enumerate them
	const mod: Record<string, unknown> = {};
	for (const key of Reflect.ownKeys(actual) as string[]) {
		if (key === 'readFileSync') continue;
		if (key === 'readdirSync') continue;
		if (key === 'promises') continue;
		try {
			mod[key] = (actual as any)[key];
		} catch {
			// skip
		}
	}
	mod.readFileSync = _readFileSync;
	mod.readdirSync = _readdirSync;
	// Clone promises with overridden access
	const promMod: Record<string, unknown> = {};
	for (const key of Reflect.ownKeys(actual.promises) as string[]) {
		if (key === 'access') continue;
		try {
			promMod[key] = (actual.promises as any)[key];
		} catch {
			// skip
		}
	}
	promMod.access = _fsAccess;
	mod.promises = promMod;
	mod.default = actual;
	return mod;
});

// Get mocked modules
import { execFileNoThrow } from '../../../main/utils/execFile';
import { clearOpenCodeEffortCache } from '../../../main/agents/opencode-effort';
import { logger } from '../../../main/utils/logger';
import { primeOmpModelCatalog, computeOmpCatalogKey } from '../../../main/agents/omp-model-catalog';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setMaestroLibLogger } from '../../../shared/maestro-lib/host';
import type { AgentDetectorDeps, ModelDiscoveryContext } from '../../../main/agents/detector';
import { readGrokModelsCache } from '../../../main/agents/detector';
import { capabilitySnapshots } from '../../../main/agents/capability-snapshot';
import { getContextWindowForAgent } from '../../../shared/agentConstants';
import { resolveAgentAccountKey } from '../../../shared/providerProfiles';
import { buildAgentEnvironment } from '../../../shared/maestro-lib/launch/env';
import * as providerProbe from '../../../main/agents/grok-probe';
import * as pathProber from '../../../main/agents/path-prober';

// The library logs and reports through its host (shared/maestro-lib/host.ts),
// which the real desktop modules register into on load. They are mocked here,
// so register the mocks instead.
setMaestroLibLogger(logger);

describe('agent-detector', () => {
	let detector: AgentDetector;
	const mockExecFileNoThrow = vi.mocked(execFileNoThrow);
	const originalPlatform = process.platform;

	beforeEach(() => {
		vi.clearAllMocks();
		// Reset fs.promises.access mock to always fail (set up via vi.mock above).
		// This ensures tests rely on 'which'/'where' command mocking instead of actual filesystem.
		_fsAccess.mockRejectedValue(new Error('ENOENT: no such file or directory'));
		_readdirSync.mockImplementation(() => {
			throw new Error('ENOENT: no such file or directory');
		});
		detector = new AgentDetector();
		// Default: no binaries found
		mockExecFileNoThrow.mockResolvedValue({ stdout: '', stderr: '', exitCode: 1 });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		// Ensure process.platform is always restored to the original value
		// This is critical because some tests modify it to test Windows/Unix behavior
		Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
	});

	const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 });
	const notFound = (stderr = 'not found') => ({ stdout: '', stderr, exitCode: 1 });

	const mockBinaries = (
		bins: Record<string, string>,
		extra?: (
			cmd: string,
			args: string[]
		) => { stdout: string; stderr: string; exitCode: number } | undefined
	) => {
		mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
			const extraRes = extra?.(cmd, args);
			if (extraRes) return extraRes;
			const found = bins[args[0]];
			return found ? ok(`${found}\n`) : notFound();
		});
	};

	const withPlatform = async <T>(platform: string, fn: () => Promise<T>): Promise<T> => {
		const prev = process.platform;
		Object.defineProperty(process, 'platform', { value: platform, configurable: true });
		try {
			return await fn();
		} finally {
			Object.defineProperty(process, 'platform', { value: prev, configurable: true });
		}
	};

	const withEnv = async <T>(
		key: string,
		value: string | undefined,
		fn: () => Promise<T>
	): Promise<T> => {
		const prev = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
		try {
			return await fn();
		} finally {
			if (prev === undefined) delete process.env[key];
			else process.env[key] = prev;
		}
	};

	const makeCapabilities = (
		value: boolean,
		overrides: Partial<AgentCapabilities> = {}
	): AgentCapabilities => ({
		supportsResume: value,
		supportsReadOnlyMode: value,
		supportsJsonOutput: value,
		supportsSessionId: value,
		supportsImageInput: value,
		supportsImageInputOnResume: value,
		supportsSlashCommands: value,
		supportsSessionStorage: value,
		supportsCostTracking: value,
		supportsUsageStats: value,
		supportsBatchMode: value,
		supportsStreaming: value,
		supportsResultMessages: value,
		supportsModelSelection: value,
		...overrides,
	});

	describe('Type exports', () => {
		it('should export AgentConfigOption interface', () => {
			const option: AgentConfigOption = {
				key: 'test',
				type: 'checkbox',
				label: 'Test',
				description: 'Test description',
				default: false,
			};
			expect(option.key).toBe('test');
			expect(option.type).toBe('checkbox');
		});

		it('should export AgentConfig interface', () => {
			const config: AgentConfig = {
				id: 'test-agent',
				name: 'Test Agent',
				binaryName: 'test',
				command: 'test',
				args: ['--flag'],
				available: true,
				path: '/usr/bin/test',
				capabilities: makeCapabilities(false),
			};
			expect(config.id).toBe('test-agent');
			expect(config.available).toBe(true);
			expect(config.capabilities).toBeDefined();
		});

		it('should support optional AgentConfig fields', () => {
			const config: AgentConfig = {
				id: 'test-agent',
				name: 'Test Agent',
				binaryName: 'test',
				command: 'test',
				args: [],
				available: false,
				customPath: '/custom/path',
				requiresPty: true,
				configOptions: [{ key: 'k', type: 'text', label: 'L', description: 'D', default: '' }],
				hidden: true,
				defaultEnvVars: { TEST_VAR: 'test-value' },
				capabilities: makeCapabilities(false, {
					supportsResume: true,
					supportsJsonOutput: true,
					supportsSessionId: true,
					supportsStreaming: true,
				}),
			};
			expect(config.customPath).toBe('/custom/path');
			expect(config.requiresPty).toBe(true);
			expect(config.hidden).toBe(true);
			expect(config.defaultEnvVars).toEqual({ TEST_VAR: 'test-value' });
			expect(config.capabilities.supportsResume).toBe(true);
		});

		it('should export AgentCapabilities interface', () => {
			const capabilities = makeCapabilities(true);
			expect(capabilities.supportsResume).toBe(true);
			expect(capabilities.supportsModelSelection).toBe(true);
			expect(capabilities.supportsImageInput).toBe(true);
			expect(capabilities.supportsImageInputOnResume).toBe(true);
		});

		it('should support select type with options in AgentConfigOption', () => {
			const option: AgentConfigOption = {
				key: 'theme',
				type: 'select',
				label: 'Theme',
				description: 'Select theme',
				default: 'dark',
				options: ['dark', 'light'],
			};
			expect(option.options).toEqual(['dark', 'light']);
		});

		it('should support argBuilder function in AgentConfigOption', () => {
			const option: AgentConfigOption = {
				key: 'verbose',
				type: 'checkbox',
				label: 'Verbose',
				description: 'Enable verbose',
				default: false,
				argBuilder: (value: boolean) => (value ? ['--verbose'] : []),
			};
			expect(option.argBuilder!(true)).toEqual(['--verbose']);
			expect(option.argBuilder!(false)).toEqual([]);
		});

		it('should support model config option with argBuilder for OpenCode', () => {
			const option: AgentConfigOption = {
				key: 'model',
				type: 'text',
				label: 'Model',
				description: 'Model to use',
				default: '',
				argBuilder: (value: string) => (value && value.trim() ? ['--model', value.trim()] : []),
			};
			expect(option.argBuilder!('')).toEqual([]);
			expect(option.argBuilder!('  ')).toEqual([]);
			expect(option.argBuilder!('ollama/qwen3:8b')).toEqual(['--model', 'ollama/qwen3:8b']);
			expect(option.argBuilder!('anthropic/claude-sonnet-4-20250514')).toEqual([
				'--model',
				'anthropic/claude-sonnet-4-20250514',
			]);
			expect(option.argBuilder!('  ollama/qwen3:8b  ')).toEqual(['--model', 'ollama/qwen3:8b']);
		});
	});

	describe('setCustomPaths', () => {
		it('should set custom paths', () => {
			detector.setCustomPaths({ 'claude-code': '/custom/claude' });
			expect(detector.getCustomPaths()).toEqual({ 'claude-code': '/custom/claude' });
		});

		it('should override previous custom paths', () => {
			detector.setCustomPaths({ 'claude-code': '/first' });
			detector.setCustomPaths({ 'openai-codex': '/second' });
			expect(detector.getCustomPaths()).toEqual({ 'openai-codex': '/second' });
		});

		it('should clear cache when paths are set', async () => {
			mockExecFileNoThrow.mockResolvedValue(ok('/usr/bin/bash\n'));
			await detector.detectAgents();
			const initialCallCount = mockExecFileNoThrow.mock.calls.length;
			detector.setCustomPaths({ 'claude-code': '/custom/claude' });
			await detector.detectAgents();
			expect(mockExecFileNoThrow.mock.calls.length).toBeGreaterThan(initialCallCount);
		});
	});

	describe('getCustomPaths', () => {
		it('should return empty object initially', () => {
			expect(detector.getCustomPaths()).toEqual({});
		});

		it('should return a copy of custom paths', () => {
			detector.setCustomPaths({ 'claude-code': '/custom/claude' });
			const paths1 = detector.getCustomPaths();
			const paths2 = detector.getCustomPaths();
			expect(paths1).toEqual(paths2);
			expect(paths1).not.toBe(paths2);
		});

		it('should not be affected by modifications to returned object', () => {
			detector.setCustomPaths({ 'claude-code': '/original' });
			const paths = detector.getCustomPaths();
			paths['claude-code'] = '/modified';
			expect(detector.getCustomPaths()['claude-code']).toBe('/original');
		});
	});

	describe('detectAgents', () => {
		it('should return cached agents on subsequent calls', async () => {
			mockExecFileNoThrow.mockResolvedValue(ok('/usr/bin/bash\n'));
			const result1 = await detector.detectAgents();
			const callCount = mockExecFileNoThrow.mock.calls.length;
			const result2 = await detector.detectAgents();
			expect(result2).toBe(result1);
			expect(mockExecFileNoThrow.mock.calls.length).toBe(callCount);
		});

		it('should detect all defined agent types', async () => {
			mockExecFileNoThrow.mockResolvedValue(ok('/usr/bin/found\n'));
			const agents = await detector.detectAgents();
			expect(agents.length).toBe(getAgentIds().length);
			expect(agents.map((a) => a.id)).toEqual(
				expect.arrayContaining([
					'terminal',
					'claude-code',
					'codex',
					'gemini-cli',
					'antigravity',
					'qwen3-coder',
					'hermes',
					'pi',
					'opencode',
					'factory-droid',
					'copilot-cli',
				])
			);
		});

		it('should mark agents as available when binary is found', async () => {
			mockExecFileNoThrow.mockResolvedValue(ok('/usr/bin/claude\n'));
			const claude = (await detector.detectAgents()).find((a) => a.id === 'claude-code');
			expect(claude).toMatchObject({ available: true, path: '/usr/bin/claude' });
		});

		it('should mark agents as unavailable when binary is not found', async () => {
			mockExecFileNoThrow.mockResolvedValue(notFound());
			const codex = (await detector.detectAgents()).find((a) => a.id === 'codex');
			expect(codex?.available).toBe(false);
			expect(codex?.path).toBeUndefined();
		});

		it('should handle mixed availability', async () => {
			const terminalBinary = process.platform === 'win32' ? 'powershell.exe' : 'bash';
			mockBinaries({
				[terminalBinary]: `/usr/bin/${terminalBinary}`,
				claude: '/usr/bin/claude',
				hermes: '/usr/bin/hermes',
			});
			const agents = await detector.detectAgents();
			expect(agents.find((a) => a.id === 'terminal')?.available).toBe(true);
			expect(agents.find((a) => a.id === 'claude-code')?.available).toBe(true);
			expect(agents.find((a) => a.id === 'hermes')?.available).toBe(true);
			expect(agents.find((a) => a.id === 'codex')?.available).toBe(false);
			expect(agents.find((a) => a.id === 'pi')?.available).toBe(false);
		});

		it('warms the default-identity omp catalog when omp detection succeeds', async () => {
			mockBinaries({ omp: '/usr/bin/omp' });
			await detector.detectAgents();
			expect(primeOmpModelCatalog).toHaveBeenCalledTimes(1);
			const [command, env, key] = vi.mocked(primeOmpModelCatalog).mock.calls[0];
			expect(command).toBe('/usr/bin/omp');
			expect(key).toBe(computeOmpCatalogKey('/usr/bin/omp', undefined));
			const pathEntries = (env?.PATH ?? '').split(path.delimiter);
			expect(pathEntries[0]).toBe(path.dirname('/usr/bin/omp'));
			expect(pathEntries.length).toBeGreaterThan(1);
		});

		it('does not warm the omp catalog when omp is not installed', async () => {
			mockExecFileNoThrow.mockResolvedValue(notFound());
			await detector.detectAgents();
			expect(primeOmpModelCatalog).not.toHaveBeenCalled();
		});

		it.each([
			['Hermes', 'hermes', 'hermes', '/usr/local/bin/hermes', true],
			['Pi', 'pi', 'pi', undefined, false],
			['Pi', 'pi', 'pi', '/usr/local/bin/pi', true],
		])(
			'should detect %s metadata (available=%s)',
			async (name, id, binaryName, binPath, available) => {
				if (binPath) mockBinaries({ [binaryName]: binPath });
				else mockExecFileNoThrow.mockResolvedValue(notFound());
				const agent = (await detector.detectAgents()).find((a) => a.id === id);
				expect(agent).toMatchObject({ available, path: binPath, name, binaryName });
			}
		);

		it('should use deduplication for parallel calls', async () => {
			mockExecFileNoThrow.mockImplementation(async () => {
				await new Promise((resolve) => setTimeout(resolve, 50));
				return ok('/usr/bin/found\n');
			});
			const results = await Promise.all([
				detector.detectAgents(),
				detector.detectAgents(),
				detector.detectAgents(),
			]);
			expect(results[0]).toBe(results[1]);
			expect(results[1]).toBe(results[2]);
		});

		it('should include agent metadata', async () => {
			mockExecFileNoThrow.mockResolvedValue(ok('/usr/bin/claude\n'));
			const claude = (await detector.detectAgents()).find((a) => a.id === 'claude-code');
			expect(claude).toMatchObject({
				name: 'Claude Code',
				binaryName: 'claude',
				command: 'claude',
				args: expect.arrayContaining(['--print', '--verbose']),
				fullAccessArgs: expect.arrayContaining(['--dangerously-skip-permissions']),
			});
		});

		it('should include terminal as hidden agent', async () => {
			mockExecFileNoThrow.mockResolvedValue(ok('/bin/bash\n'));
			const terminal = (await detector.detectAgents()).find((a) => a.id === 'terminal');
			expect(terminal?.hidden).toBe(true);
			expect(terminal?.requiresPty).toBe(true);
		});

		it('should log agent detection progress', async () => {
			mockExecFileNoThrow.mockResolvedValue(ok('/usr/bin/claude\n'));
			await detector.detectAgents();
			expect(logger.info).toHaveBeenCalledWith(
				expect.stringContaining('Agent detection starting'),
				'AgentDetector'
			);
			const completeCall = logger.info.mock.calls.find((call) =>
				call[0].includes('Agent detection complete')
			);
			expect(completeCall?.[1]).toBe('AgentDetector');
		});

		it('should log when agents are found', async () => {
			mockBinaries({ claude: '/usr/bin/claude' });
			await detector.detectAgents();
			expect(logger.info).toHaveBeenCalledWith(
				expect.stringContaining('Claude Code'),
				'AgentDetector'
			);
		});

		it('should log warnings for missing agents (except bash)', async () => {
			mockExecFileNoThrow.mockResolvedValue(notFound(''));
			await detector.detectAgents();
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('Claude Code'),
				'AgentDetector'
			);
			const bashWarning = (logger.warn as any).mock.calls.find(
				(call: any[]) => call[0].includes('Terminal') && call[0].includes('bash')
			);
			expect(bashWarning).toBeUndefined();
		});
	});

	describe('custom path detection', () => {
		beforeEach(() => {
			vi.spyOn(fs.promises, 'stat').mockRejectedValue(new Error('ENOENT'));
			vi.spyOn(fs.promises, 'access').mockResolvedValue(undefined);
		});

		it('should check custom path when set', async () => {
			const statMock = vi
				.spyOn(fs.promises, 'stat')
				.mockResolvedValue({ isFile: () => true } as fs.Stats);
			detector.setCustomPaths({ 'claude-code': '/custom/claude' });
			await detector.detectAgents();
			expect(statMock).toHaveBeenCalledWith('/custom/claude');
		});

		it('should use custom path when valid', async () => {
			vi.spyOn(fs.promises, 'stat').mockResolvedValue({ isFile: () => true } as fs.Stats);
			detector.setCustomPaths({ 'claude-code': '/custom/claude' });
			const claude = (await detector.detectAgents()).find((a) => a.id === 'claude-code');
			expect(claude).toMatchObject({
				available: true,
				path: '/custom/claude',
				customPath: '/custom/claude',
			});
		});

		it('should reject non-file custom paths', async () => {
			vi.spyOn(fs.promises, 'stat').mockResolvedValue({ isFile: () => false } as fs.Stats);
			vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('ENOENT'));
			detector.setCustomPaths({ 'claude-code': '/custom/claude-dir' });
			const claude = (await detector.detectAgents()).find((a) => a.id === 'claude-code');
			expect(claude?.available).toBe(false);
		});

		it('should reject non-executable custom paths on Unix', async () => {
			await withPlatform('darwin', async () => {
				vi.spyOn(fs.promises, 'stat').mockResolvedValue({ isFile: () => true } as fs.Stats);
				vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('EACCES'));
				const unixDetector = new AgentDetector();
				unixDetector.setCustomPaths({ 'claude-code': '/custom/claude' });
				const claude = (await unixDetector.detectAgents()).find((a) => a.id === 'claude-code');
				expect(claude?.available).toBe(false);
				expect(logger.warn).toHaveBeenCalledWith(
					expect.stringContaining('not executable'),
					'PathProber'
				);
			});
		});

		it('should skip X_OK permission check on Windows for custom paths', async () => {
			await withPlatform('win32', async () => {
				const accessMock = vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('ENOENT'));
				vi.spyOn(fs.promises, 'stat').mockResolvedValue({ isFile: () => true } as fs.Stats);
				const winDetector = new AgentDetector();
				winDetector.setCustomPaths({ 'claude-code': 'C:\\custom\\claude.exe' });
				const claude = (await winDetector.detectAgents()).find((a) => a.id === 'claude-code');
				expect(claude?.available).toBe(true);
				expect(accessMock.mock.calls.filter((call) => call[1] === fs.constants.X_OK)).toHaveLength(
					0
				);
			});
		});

		it('should fall back to PATH when custom path is invalid', async () => {
			await withPlatform('darwin', async () => {
				vi.spyOn(fs.promises, 'stat').mockRejectedValue(new Error('ENOENT'));
				vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('ENOENT'));
				mockBinaries({ claude: '/usr/bin/claude' });
				const unixDetector = new AgentDetector();
				unixDetector.setCustomPaths({ 'claude-code': '/invalid/path' });
				const claude = (await unixDetector.detectAgents()).find((a) => a.id === 'claude-code');
				expect(claude).toMatchObject({ available: true, path: '/usr/bin/claude' });
				expect(claude?.customPath).toBeUndefined();
				expect(logger.warn).toHaveBeenCalledWith(
					expect.stringContaining('custom path not valid'),
					'AgentDetector'
				);
			});
		});

		it('should log when found at custom path', async () => {
			vi.spyOn(fs.promises, 'stat').mockResolvedValue({ isFile: () => true } as fs.Stats);
			detector.setCustomPaths({ 'claude-code': '/custom/claude' });
			await detector.detectAgents();
			expect(logger.info).toHaveBeenCalledWith(
				expect.stringContaining('custom path'),
				'AgentDetector'
			);
		});

		it('should log when falling back to PATH after invalid custom path', async () => {
			vi.spyOn(fs.promises, 'stat').mockRejectedValue(
				Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
			);
			mockBinaries({ claude: '/usr/bin/claude' });
			detector.setCustomPaths({ 'claude-code': '/invalid/path' });
			await detector.detectAgents();
			expect(logger.info).toHaveBeenCalledWith(
				expect.stringContaining('found in PATH'),
				'AgentDetector'
			);
		});
	});

	describe('binary detection', () => {
		it('should keep the which lookup each missing agent ran', async () => {
			await withPlatform('darwin', async () => {
				const unixDetector = new AgentDetector();
				mockExecFileNoThrow.mockImplementation(async (_cmd, args) => ({
					stdout: '',
					stderr: `${(args ?? []).join(' ')} not found`,
					exitCode: 1,
				}));

				await unixDetector.detectAgents();

				const call = mockExecFileNoThrow.mock.calls.find(
					([cmd, args]) => cmd === 'which' && args?.[0] === 'claude'
				);
				const env = call?.[3] as NodeJS.ProcessEnv;
				const callsAfterDetection = mockExecFileNoThrow.mock.calls.length;

				expect(unixDetector.getLookupAttempt('claude-code')).toEqual({
					command: 'which',
					searchedPath: env.PATH,
					exitCode: 1,
					stderr: 'claude not found',
				});
				// Reading it back runs no second lookup.
				expect(mockExecFileNoThrow.mock.calls.length).toBe(callsAfterDetection);

				unixDetector.clearCache();
				expect(unixDetector.getLookupAttempt('claude-code')).toBeUndefined();
			});
		});

		it.each([
			['darwin', 'which', '/usr/bin/claude\n'],
			['win32', 'where', 'C:\\claude.exe\n'],
		])('should use %s command on %s', async (platform, expectedCmd, stdout) => {
			await withPlatform(platform, async () => {
				vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('ENOENT'));
				mockExecFileNoThrow.mockResolvedValue(ok(stdout));
				await new AgentDetector().detectAgents();
				expect(mockExecFileNoThrow).toHaveBeenCalledWith(
					expectedCmd,
					expect.any(Array),
					undefined,
					expect.any(Object)
				);
			});
		});

		it('should take first match when multiple paths returned', async () => {
			mockExecFileNoThrow.mockResolvedValue(
				ok('/usr/local/bin/claude\n/usr/bin/claude\n/home/user/bin/claude\n')
			);
			const claude = (await detector.detectAgents()).find((a) => a.id === 'claude-code');
			expect(claude?.path).toBe('/usr/local/bin/claude');
		});

		it('should handle exceptions in binary detection', async () => {
			mockExecFileNoThrow.mockRejectedValue(new Error('spawn failed'));
			const agents = await detector.detectAgents();
			expect(agents.every((a) => !a.available)).toBe(true);
		});
	});

	describe('expanded environment', () => {
		const expectExpandedPathContains = (...snippets: string[]) => {
			for (const snippet of snippets) {
				expect(mockExecFileNoThrow).toHaveBeenCalledWith(
					expect.any(String),
					expect.any(Array),
					undefined,
					expect.objectContaining({ PATH: expect.stringContaining(snippet) })
				);
			}
		};

		it('should expand PATH with common directories', async () => {
			await detector.detectAgents();
			const expected1 =
				process.platform === 'win32'
					? path.join(os.homedir(), '.local', 'bin')
					: '/opt/homebrew/bin';
			const expected2 =
				process.platform === 'win32' ? path.join(os.homedir(), 'scoop', 'shims') : '/usr/local/bin';
			expectExpandedPathContains(expected1, expected2);
		});

		it('should include user-specific paths based on actual homedir', async () => {
			await withPlatform('darwin', async () => {
				const actualHome = os.homedir();
				await new AgentDetector().detectAgents();
				expectExpandedPathContains(`${actualHome}/.local/bin`, `${actualHome}/.claude/local`);
			});
		});

		it('should preserve existing PATH', async () => {
			await withEnv('PATH', '/existing/path:/another/path', async () => {
				await new AgentDetector().detectAgents();
				expectExpandedPathContains('/existing/path');
			});
		});

		it('should not duplicate paths already in PATH', async () => {
			const testPath =
				process.platform === 'win32'
					? path.join(os.homedir(), '.local', 'bin')
					: '/opt/homebrew/bin';
			const delimiter = process.platform === 'win32' ? ';' : ':';
			await withEnv('PATH', `${testPath}${delimiter}/usr/bin`, async () => {
				await new AgentDetector().detectAgents();
				const env = mockExecFileNoThrow.mock.calls[0][3] as NodeJS.ProcessEnv;
				expect((env.PATH || '').split(delimiter).filter((p) => p === testPath)).toHaveLength(1);
			});
		});

		it('should handle empty PATH', async () => {
			await withPlatform('darwin', () =>
				withEnv('PATH', '', async () => {
					await new AgentDetector().detectAgents();
					expectExpandedPathContains('/opt/homebrew/bin');
				})
			);
		});
	});

	describe('getAgent', () => {
		it('should return agent by ID', async () => {
			mockExecFileNoThrow.mockResolvedValue(ok('/usr/bin/claude\n'));
			const agent = await detector.getAgent('claude-code');
			expect(agent).toMatchObject({ id: 'claude-code', name: 'Claude Code' });
		});

		it('should return null for unknown ID', async () => {
			mockExecFileNoThrow.mockResolvedValue(notFound(''));
			expect(await detector.getAgent('unknown-agent')).toBeNull();
		});

		it('should trigger detection if not cached', async () => {
			mockExecFileNoThrow.mockResolvedValue(ok('/usr/bin/claude\n'));
			await detector.getAgent('claude-code');
			expect(mockExecFileNoThrow).toHaveBeenCalled();
		});

		it('should use cache for subsequent calls', async () => {
			mockExecFileNoThrow.mockResolvedValue(ok('/usr/bin/claude\n'));
			await detector.getAgent('claude-code');
			const singleCallCount = mockExecFileNoThrow.mock.calls.length;
			await detector.getAgent('claude-code');
			expect(mockExecFileNoThrow.mock.calls.length).toBe(singleCallCount);
			await detector.detectAgents();
			const fullCallCount = mockExecFileNoThrow.mock.calls.length;
			await detector.getAgent('terminal');
			expect(mockExecFileNoThrow.mock.calls.length).toBe(fullCallCount);
		});
	});

	describe('clearCache', () => {
		it('should clear cached agents', async () => {
			mockExecFileNoThrow.mockResolvedValue(ok('/usr/bin/claude\n'));
			await detector.detectAgents();
			const initialCallCount = mockExecFileNoThrow.mock.calls.length;
			detector.clearCache();
			await detector.detectAgents();
			expect(mockExecFileNoThrow.mock.calls.length).toBeGreaterThan(initialCallCount);
		});

		it('should allow re-detection with different results', async () => {
			mockBinaries({ claude: '/usr/bin/claude' });
			expect((await detector.detectAgents()).find((a) => a.id === 'claude-code')?.available).toBe(
				true
			);
			detector.clearCache();
			mockExecFileNoThrow.mockResolvedValue(notFound(''));
			expect((await detector.detectAgents()).find((a) => a.id === 'claude-code')?.available).toBe(
				false
			);
		});
	});

	describe('edge cases', () => {
		it('should handle whitespace-only stdout from which', async () => {
			mockExecFileNoThrow.mockResolvedValue(ok('   \n\t\n'));
			const agents = await detector.detectAgents();
			expect(agents.every((a) => !a.available || a.id === 'terminal')).toBe(true);
		});

		it('should handle concurrent detectAgents and clearCache', async () => {
			mockExecFileNoThrow.mockImplementation(async () => {
				await new Promise((resolve) => setTimeout(resolve, 50));
				return ok('/usr/bin/found\n');
			});
			const detectPromise = detector.detectAgents();
			detector.clearCache();
			const result = await detectPromise;
			expect(result?.length).toBe(getAgentIds().length);
		});

		it('should handle very long PATH', async () => {
			await withEnv('PATH', Array(1000).fill('/some/path').join(':'), async () => {
				await new AgentDetector().detectAgents();
				expect(mockExecFileNoThrow).toHaveBeenCalled();
			});
		});

		it('should include all system paths in expanded environment', async () => {
			await withPlatform('darwin', async () => {
				await new AgentDetector().detectAgents();
				const pathEnv = (mockExecFileNoThrow.mock.calls[0][3] as NodeJS.ProcessEnv).PATH || '';
				for (const dir of ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin']) {
					expect(pathEnv).toContain(dir);
				}
			});
		});

		it('should handle undefined PATH', async () => {
			await withEnv('PATH', undefined, async () => {
				await new AgentDetector().detectAgents();
				expect(mockExecFileNoThrow).toHaveBeenCalled();
			});
		});
	});

	describe('Grok selected-context discovery', () => {
		const root = path.resolve('synthetic-grok-discovery');
		let context: ModelDiscoveryContext;
		let probe: MockInstance<typeof providerProbe.runProviderProbe>;
		const readObservation = vi.fn<NonNullable<AgentDetectorDeps['grokAcpObservation']>>();
		let owned: NonNullable<ReturnType<typeof readObservation>>;

		beforeEach(() => {
			context = {
				target: { kind: 'local' },
				cwd: path.join(root, 'project'),
				customPath: path.join(root, 'custom bin', 'grok'),
				configGeneration: 'revision-1',
				model: 'private/deployment',
				effort: 'max',
				environment: {
					surface: 'desktop',
					globalShellEnvVars: {
						GROK_HOME: path.join(root, 'global'),
						GROK_AUTH_PATH: path.join(root, 'auth-a.json'),
					},
					agentCustomEnvVars: { GROK_HOME: path.join(root, 'provider') },
					sessionCustomEnvVars: { GROK_HOME: path.join(root, 'account-a') },
				},
			};
			vi.spyOn(pathProber, 'checkCustomPath').mockImplementation(async (binary) => ({
				exists: true,
				path: binary,
			}));
			_readFileSync.mockReset().mockImplementation(() => {
				throw new Error('ENOENT');
			});
			vi.spyOn(Date, 'now').mockReturnValue(1000);
			// Independent launch receipt, never constructed from the callback's requested selection.
			owned = {
				launch: {
					command: context.customPath!,
					cwd: context.cwd,
					env: buildAgentEnvironment({
						...context.environment,
						extraPathDirs: [path.dirname(context.customPath!)],
					}),
				},
				agentVersion: '1.0.70',
				configGeneration: 'revision-1',
				observation: {
					account: 'account-a',
					host: 'local',
					cwd: context.cwd,
					sessionId: 'native-a',
					processGeneration: 'process-a',
					observedAt: 1000,
					configuration: {
						agentVersion: '1.0.70',
						model: context.model,
						configOptions: [
							{
								id: 'reasoning_effort',
								type: 'select',
								currentValue: 'max',
								options: [{ value: 'max', name: 'Max' }],
							},
						],
					},
					models: {
						currentModelId: context.model!,
						availableModels: [{ modelId: 'visible-alias', name: 'Visible' }],
					},
				},
			};
			readObservation.mockReset().mockImplementation(() => owned);
			detector = new AgentDetector(undefined, { grokAcpObservation: readObservation });
			probe = vi.spyOn(providerProbe, 'runProviderProbe');
		});

		afterEach(() => {
			expect(probe).not.toHaveBeenCalled();
			// The one file discovery may read is the account's own models_cache.json.
			for (const [file] of _readFileSync.mock.calls) {
				expect(path.basename(String(file))).toBe('models_cache.json');
			}
			expect(_fsAccess).not.toHaveBeenCalled();
			expect(mockExecFileNoThrow).not.toHaveBeenCalled();
		});

		it.each([
			['malformed', '{'],
			['empty', '{"models":{}}'],
			['hidden', '{"models":{"internal":{"info":{"id":"internal","hidden":true}}}}'],
			[
				'stale',
				'{"version":"0.2.93","timestamp":0,"models":{"old":{"info":{"id":"old","context_window":500000}}}}',
			],
		])('ignores %s native cache bytes and uses the owned ACP catalog', async (_label, cache) => {
			_readFileSync.mockReturnValue(cache);
			expect(await detector.discoverModels('grok', false, context)).toEqual([
				'visible-alias',
				context.model,
			]);
			expect(pathProber.checkCustomPath).toHaveBeenCalledWith(context.customPath);
			expect(readObservation).toHaveBeenCalledWith({ ...owned.launch, model: context.model });
		});

		// The account's own models_cache.json supplies per-model windows,
		// and the menus only when no owned ACP observation answers.
		describe('account models_cache.json (grok 1.0.70 fixture)', () => {
			const accountDir = path.join(root, 'account-a');
			const accountKey = resolveAgentAccountKey('grok', { GROK_HOME: accountDir }, os.homedir())!;
			let fixture = '';
			let cacheBytes: string | undefined;
			const windowFor = (model: string | null, key: string | null = accountKey) =>
				getContextWindowForAgent('grok', capabilitySnapshots.get('grok'), {
					model,
					accountKey: key,
				});

			beforeAll(async () => {
				const actualFs = await vi.importActual<typeof import('fs')>('fs');
				fixture = actualFs.readFileSync(
					path.join(__dirname, '../../fixtures/grok/models_cache-1.0.70.json'),
					'utf8'
				);
			});

			beforeEach(() => {
				cacheBytes = fixture;
				_readFileSync.mockImplementation((file: unknown) => {
					if (String(file) === path.join(accountDir, 'models_cache.json') && cacheBytes) {
						return cacheBytes;
					}
					throw new Error('ENOENT');
				});
				capabilitySnapshots.__resetForTests();
				capabilitySnapshots.markOk('grok', { path: context.customPath });
				context.model = 'grok-4.5';
				context.effort = '';
				owned.observation.configuration.model = 'grok-4.5';
				owned.observation.models!.currentModelId = 'grok-4.5';
				owned.launch.env = buildAgentEnvironment({
					...context.environment,
					extraPathDirs: [path.dirname(context.customPath!)],
				});
			});

			afterEach(() => capabilitySnapshots.__resetForTests());

			it('reads model ids, windows and effort values and nothing that identifies the account', () => {
				const read = readGrokModelsCache(accountDir);
				expect(read).toEqual({
					models: ['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-4.5'],
					contextWindows: {
						'grok-4.7': 256000,
						'grok-4.7-build-fast': 256000,
						'grok-4.6': 256000,
						'grok-4.5': 256000,
					},
					efforts: {
						'grok-4.7': ['xhigh', 'high', 'medium', 'low'],
						'grok-4.7-build-fast': ['xhigh', 'high', 'medium', 'low'],
						'grok-4.6': ['xhigh', 'high', 'medium', 'low'],
						'grok-4.5': ['high', 'medium', 'low'],
					},
				});
				expect(JSON.stringify(read)).not.toMatch(/synthetic\.invalid|bearer|identity|origin/);
				// The fixture itself carries no account identity, auth method, origin or key.
				const raw = JSON.parse(fixture);
				expect([raw.identity, raw.auth_method, raw.origin, raw.etag]).toEqual([
					null,
					null,
					null,
					null,
				]);
				for (const entry of Object.values(raw.models) as Array<Record<string, unknown>>) {
					expect([entry.api_key, entry.env_key, entry.api_base_url]).toEqual([null, null, null]);
				}
			});

			it('serves menus and the window from the cache when no owned observation answers', async () => {
				readObservation.mockReturnValue(undefined);
				expect(await detector.discoverGrokOptions(context)).toEqual({
					status: 'discovered',
					options: ['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-4.5'],
					configuredValue: 'grok-4.5',
				});
				expect(await detector.discoverGrokOptions(context, 'effort')).toMatchObject({
					status: 'discovered',
					options: ['high', 'medium', 'low'],
				});
				expect(capabilitySnapshots.get('grok')?.accountModelContextWindows).toEqual({
					[accountKey]: {
						windows: {
							'grok-4.7': 256000,
							'grok-4.7-build-fast': 256000,
							'grok-4.6': 256000,
							'grok-4.5': 256000,
						},
					},
				});
				expect(windowFor('grok-4.5')).toBe(256000);
				expect(windowFor('grok-4.5', `${accountKey}-other`)).toBe(0);
			});

			it('gives no window or effort menu for a model the cache does not list', async () => {
				readObservation.mockReturnValue(undefined);
				context.model = 'private/deployment';
				expect(await detector.discoverGrokOptions(context)).toMatchObject({
					status: 'configured-fallback',
					options: [
						'grok-4.7',
						'grok-4.7-build-fast',
						'grok-4.6',
						'grok-4.5',
						'private/deployment',
					],
					reason: 'metadata-unavailable',
				});
				expect(await detector.discoverGrokOptions(context, 'effort')).toMatchObject({
					status: 'unavailable',
					options: [],
				});
				expect(windowFor('private/deployment')).toBe(0);
				expect(windowFor(null)).toBe(0);
			});

			it.each([
				['missing', undefined],
				['malformed', '{'],
				['models-less', '{"grok_version":"1.0.70"}'],
			])('keeps the window unknown and logs at debug for a %s file', async (_label, bytes) => {
				readObservation.mockReturnValue(undefined);
				await detector.discoverGrokOptions(context);
				expect(windowFor('grok-4.5')).toBe(256000);
				cacheBytes = bytes;
				vi.mocked(logger.debug).mockClear();
				expect(readGrokModelsCache(accountDir)).toBeNull();
				expect(logger.debug).toHaveBeenCalledWith(
					'Grok models_cache.json unavailable or malformed',
					'AgentDetector'
				);
				expect(await detector.discoverGrokOptions(context)).toEqual({
					status: 'configured-fallback',
					options: ['grok-4.5'],
					configuredValue: 'grok-4.5',
					reason: 'discovery-unavailable',
				});
				// The account's earlier entry is dropped rather than kept stale.
				expect(capabilitySnapshots.get('grok')?.accountModelContextWindows).toBeUndefined();
				expect(windowFor('grok-4.5')).toBe(0);
			});

			it('lets the owned ACP observation win the menus while the cache keeps the window', async () => {
				expect(await detector.discoverGrokOptions(context)).toEqual({
					status: 'configured-fallback',
					options: ['visible-alias', 'grok-4.5'],
					configuredValue: 'grok-4.5',
					reason: 'metadata-unavailable',
				});
				expect(await detector.discoverGrokOptions(context, 'effort')).toMatchObject({
					status: 'discovered',
					options: ['max'],
				});
				expect(windowFor('grok-4.5')).toBe(256000);
				// With no configured model the observed current model is the account default.
				context.model = '';
				owned.observation.configuration.model = 'grok-4.6';
				await detector.discoverGrokOptions(context);
				expect(capabilitySnapshots.get('grok')?.accountModelContextWindows?.[accountKey]).toEqual(
					expect.objectContaining({ defaultModel: 'grok-4.6' })
				);
				expect(windowFor(null)).toBe(256000);
				expect(windowFor('grok-4.5')).toBe(256000);
			});
		});

		it('withholds unscoped models and static config options without probing', async () => {
			expect(await detector.discoverModels('grok')).toEqual([]);
			expect(await detector.discoverConfigOptions('grok', 'model')).toEqual(['']);
			expect(await detector.discoverConfigOptions('grok', 'reasoningEffort')).toEqual(['']);
			expect(probe).not.toHaveBeenCalled();
			expect(pathProber.checkCustomPath).not.toHaveBeenCalled();
		});

		it.each(['remote', 'unresolved', 'relative-cwd'] as const)(
			'never reuses a local catalog for %s context',
			async (kind) => {
				await detector.discoverModels('grok', false, context);
				probe.mockClear();
				vi.mocked(pathProber.checkCustomPath).mockClear();
				if (kind === 'remote')
					context.target = {
						kind,
						remote: {
							id: 'remote-a',
							name: 'Synthetic',
							host: 'example.invalid',
							port: 22,
							username: 'fixture',
							privateKeyPath: '',
							enabled: true,
						},
					};
				else if (kind === 'unresolved')
					context.target = {
						kind,
						reason: 'remote-not-found',
						message: 'Synthetic missing host',
					};
				else context.cwd = 'relative-project';
				expect(await detector.discoverModels('grok', false, context)).toEqual([context.model]);
				context.model = '';
				expect(await detector.discoverModels('grok', false, context)).toEqual([]);
				expect(probe).not.toHaveBeenCalled();
				expect(pathProber.checkCustomPath).not.toHaveBeenCalled();
				expect(readObservation).toHaveBeenCalledTimes(1);
			}
		);

		it.each(['empty', 'unavailable'] as const)(
			'preserves configured selections with an %s catalog',
			async (kind) => {
				owned.observation.models =
					kind === 'empty' ? { currentModelId: context.model!, availableModels: [] } : undefined;
				expect(await detector.discoverConfigOptions('grok', 'model', false, context)).toEqual([
					'',
					context.model,
				]);
				expect(
					await detector.discoverConfigOptions('grok', 'reasoningEffort', false, context)
				).toEqual(['', 'max']);
				context.model = '';
				expect(await detector.discoverGrokOptions(context)).toMatchObject({
					status: kind === 'empty' ? 'discovered' : 'unavailable',
					options: [],
				});
			}
		);

		it('keeps configured models without an owned process or a fallback probe', async () => {
			await detector.discoverGrokOptions(context);
			readObservation.mockReturnValue(undefined);
			expect(await detector.discoverModels('grok', false, context)).toEqual([context.model]);
			expect(await detector.discoverGrokOptions(context)).toMatchObject({
				status: 'configured-fallback',
				reason: 'discovery-unavailable',
			});
		});

		it.each(['binary', 'cwd', 'account', 'endpoint', 'version', 'generation'] as const)(
			'separates cached catalogs by %s',
			async (scope) => {
				expect(await detector.discoverModels('grok', false, context)).toEqual([
					'visible-alias',
					context.model,
				]);
				const changed = { ...context, environment: { ...context.environment } };
				if (scope === 'binary') changed.customPath = path.join(root, 'other bin', 'grok');
				if (scope === 'cwd') changed.cwd = path.join(root, 'other project');
				if (scope === 'account')
					changed.environment.sessionCustomEnvVars = { GROK_HOME: path.join(root, 'account-b') };
				if (scope === 'endpoint')
					changed.environment.globalShellEnvVars = {
						...context.environment.globalShellEnvVars,
						GROK_API_BASE_URL: 'https://synthetic.invalid/v1',
					};
				if (scope === 'generation') changed.configGeneration = 'revision-2';
				if (scope === 'version') owned.agentVersion = '1.0.71';
				expect(await detector.discoverGrokOptions(changed)).toMatchObject({
					status: 'configured-fallback',
					options: [context.model],
					reason: 'discovery-unavailable',
				});
				owned.launch = {
					command: changed.customPath!,
					cwd: changed.cwd,
					env: buildAgentEnvironment({
						...changed.environment,
						extraPathDirs: [path.dirname(changed.customPath!)],
					}),
				};
				owned.configGeneration = changed.configGeneration!;
				if (scope === 'account') owned.observation.account = 'account-b';
				owned.observation.cwd = changed.cwd;
				owned.observation.configuration.agentVersion = owned.agentVersion;
				owned.observation.models!.availableModels = [{ modelId: 'next-alias', name: 'Next' }];
				expect(await detector.discoverModels('grok', false, changed)).toEqual([
					'next-alias',
					context.model,
				]);
				expect(readObservation).toHaveBeenCalledTimes(3);
				expect(readObservation.mock.calls.at(-1)?.[0]).toMatchObject({
					command: changed.customPath,
					cwd: changed.cwd,
					env: { GROK_HOME: changed.environment.sessionCustomEnvVars?.GROK_HOME },
				});
			}
		);

		it('rechecks ownership on cache hits without caching a configured model', async () => {
			await detector.discoverModels('grok', false, context);
			context.model = 'other-model';
			expect(await detector.discoverModels('grok', false, context)).toEqual([
				'visible-alias',
				'other-model',
			]);
			context.model = 'visible-alias';
			expect(await detector.discoverModels('grok', false, context)).toEqual(['visible-alias']);
			expect(readObservation).toHaveBeenCalledTimes(3);
		});

		it('invalidates effort menus when the selected or acknowledged model changes', async () => {
			expect(await detector.discoverGrokOptions(context, 'effort')).toMatchObject({
				status: 'discovered',
				options: ['max'],
			});
			context.model = 'new-model';
			expect(await detector.discoverGrokOptions(context, 'reasoningEffort')).toMatchObject({
				status: 'configured-fallback',
				options: ['max'],
				reason: 'metadata-unavailable',
			});
			owned.observation.configuration.model = context.model;
			owned.observation.configuration.configOptions = [];
			expect(await detector.discoverGrokOptions(context, 'effort')).toMatchObject({
				status: 'configured-fallback',
			});
			context.effort = '';
			expect(await detector.discoverGrokOptions(context, 'effort')).toMatchObject({
				status: 'unavailable',
				options: [],
			});
		});

		it('detaches caller selections and returned menus, and rejects a mutated host receipt', async () => {
			const pending = detector.discoverGrokOptions(context);
			context.environment.sessionCustomEnvVars!.GROK_HOME = path.join(root, 'changed-mid-lookup');
			const result = await pending;
			expect(result.options).toEqual(['visible-alias', context.model]);
			result.options.push('caller-injected');
			context.environment.sessionCustomEnvVars!.GROK_HOME = path.join(root, 'account-a');
			expect((await detector.discoverGrokOptions(context)).options).toEqual([
				'visible-alias',
				context.model,
			]);
			readObservation.mockImplementation((selection) => {
				selection.env.GROK_HOME = path.join(root, 'host-injected');
				return {
					...owned,
					launch: { command: selection.command, cwd: selection.cwd, env: selection.env },
				};
			});
			expect(await detector.discoverGrokOptions(context)).toMatchObject({
				status: 'configured-fallback',
				options: [context.model],
			});
		});

		it('keeps host errors payload-free and never reuses a cached menu after a failed read', async () => {
			await detector.discoverGrokOptions(context);
			readObservation.mockImplementation(() => {
				throw new Error('synthetic-secret-receipt');
			});
			expect(await detector.discoverGrokOptions(context)).toMatchObject({
				status: 'configured-fallback',
				reason: 'discovery-unavailable',
			});
			expect(logger.debug).toHaveBeenLastCalledWith(
				'Grok discovery unavailable: owned observation unavailable',
				'AgentDetector'
			);
		});

		it.each(
			[
				'agentVersion',
				'configGeneration',
				'account',
				'host',
				'processGeneration',
				'sessionId',
			].flatMap((field) => ['missing', 'empty', 'whitespace'].map((kind) => ({ field, kind })))
		)('rejects $kind receipt $field even after a cached observation', async ({ field, kind }) => {
			await detector.discoverGrokOptions(context);
			const receipt = ['agentVersion', 'configGeneration'].includes(field)
				? owned
				: owned.observation;
			const value = kind === 'missing' ? undefined : kind === 'empty' ? '' : ' \t ';
			if (kind === 'missing') Reflect.deleteProperty(receipt, field);
			else Object.assign(receipt, { [field]: value });
			if (field === 'agentVersion')
				Object.assign(owned.observation.configuration, { agentVersion: value });
			if (field === 'configGeneration') delete context.configGeneration;
			expect(await detector.discoverGrokOptions(context)).toMatchObject({
				status: 'configured-fallback',
				options: [context.model],
				reason: 'discovery-unavailable',
			});
			context.model = '';
			expect(await detector.discoverGrokOptions(context)).toMatchObject({
				status: 'unavailable',
				options: [],
				reason: 'discovery-unavailable',
			});
		});

		it.each(['future', 'zero-ttl'] as const)(
			'rejects a %s observation without probing',
			async (kind) => {
				if (kind === 'future') owned.observation.observedAt = 1001;
				else detector = new AgentDetector(0, { grokAcpObservation: readObservation });
				expect(await detector.discoverGrokOptions(context)).toMatchObject({
					status: 'configured-fallback',
					options: [context.model],
					reason: 'discovery-unavailable',
				});
				expect(readObservation).toHaveBeenCalledOnce();
			}
		);

		it('replaces host-mutated catalogs without aliasing earlier model or effort results', async () => {
			const models = await detector.discoverGrokOptions(context);
			const efforts = await detector.discoverGrokOptions(context, 'effort');
			owned.observation.models!.availableModels[0].modelId = 'replacement';
			owned.observation.configuration.configOptions[0].options[0].value = 'low';
			const nextModels = await detector.discoverGrokOptions(context);
			const nextEfforts = await detector.discoverGrokOptions(context, 'effort');
			expect(models.options).toEqual(['visible-alias', context.model]);
			expect(efforts.options).toEqual(['max']);
			expect(nextModels.options).toEqual(['replacement', context.model]);
			expect(nextEfforts.options).toEqual(['low', 'max']);
			nextModels.options.push('caller-injected');
			nextEfforts.options.push('caller-injected');
			expect(owned.observation.models!.availableModels).toEqual([
				{ modelId: 'replacement', name: 'Visible' },
			]);
			expect(owned.observation.configuration.configOptions[0].options).toEqual([
				{ value: 'low', name: 'Max' },
			]);
		});

		it('rechecks cancellation after asynchronous executable lookup', async () => {
			await detector.discoverGrokOptions(context);
			readObservation.mockClear();
			let resolveLookup!: (value: Awaited<ReturnType<typeof pathProber.checkCustomPath>>) => void;
			vi.mocked(pathProber.checkCustomPath).mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveLookup = resolve;
					})
			);
			const controller = new AbortController();
			context.signal = controller.signal;
			const pending = detector.discoverGrokOptions(context);
			expect(readObservation).not.toHaveBeenCalled();
			controller.abort();
			resolveLookup({ exists: true, path: context.customPath });
			expect(await pending).toMatchObject({
				status: 'configured-fallback',
				options: [context.model],
				reason: 'discovery-unavailable',
			});
			expect(readObservation).not.toHaveBeenCalled();
		});

		it.each(['no-generation', 'refresh', 'expired'] as const)(
			'revalidates the receipt for %s without probing',
			async (reason) => {
				if (reason === 'no-generation') delete context.configGeneration;
				await detector.discoverModels('grok', false, context);
				if (reason === 'expired') vi.mocked(Date.now).mockReturnValue(301000);
				expect(await detector.discoverModels('grok', true, context)).toEqual(
					reason === 'expired' ? [context.model] : ['visible-alias', context.model]
				);
				expect(readObservation).toHaveBeenCalledTimes(2);
			}
		);
	});

	describe('discoverModels', () => {
		const mockOpenCodeWithModels = (
			modelsResult: { stdout: string; stderr: string; exitCode: number } = ok(
				'opencode/gpt-5-nano\nopencode/grok-code\nollama/qwen3:8b\n'
			)
		) =>
			mockBinaries({ opencode: '/usr/bin/opencode', bash: '/bin/bash' }, (cmd, args) =>
				cmd === '/usr/bin/opencode' && args[0] === 'models' ? modelsResult : undefined
			);

		beforeEach(async () => {
			mockOpenCodeWithModels();
			await detector.detectAgents();
		});

		const detectClaude = async () => {
			mockBinaries({ claude: '/usr/bin/claude', bash: '/bin/bash' });
			detector.clearCache();
			await detector.detectAgents();
		};

		const catalogShapeA = (...ids: string[]) =>
			JSON.stringify({
				document: {
					surfaces: {
						chat: { model_selector_config: [{ models: [{ id: 'chat-only-model' }] }] },
						cc: { model_selector_config: [{ models: ids.map((id) => ({ id })) }] },
					},
				},
			});

		const catalogShapeB = (surface: string, ...ids: string[]) =>
			JSON.stringify({
				version: 2,
				fetchedAt: 1790690260525,
				staleAt: 1790690260525,
				catalog: {
					surface,
					config: {
						id: 'default',
						models: ids.map((id) => ({ id, thinking: true })),
						settings_vocabulary: {},
					},
				},
			});

		const mockReadFiles = (rules: Array<[string, string]>) => {
			_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
				if (typeof filePath === 'string') {
					for (const [match, content] of rules) {
						if (filePath.includes(match)) return content;
					}
				}
				throw new Error('ENOENT');
			});
		};

		it('should discover models from the Claude Code model catalog (shape A)', async () => {
			_readdirSync.mockReturnValue(['published-floor.json', 'published-abc123.json']);
			mockReadFiles([
				['published-abc123.json', catalogShapeA('claude-opus-5-5', 'claude-sonnet-5-5')],
			]);
			await detectClaude();

			const models = await detector.discoverModels('claude-code');
			expect(models.slice(0, 6)).toEqual([
				'fable',
				'sonnet',
				'opus',
				'haiku',
				'opus[1m]',
				'sonnet[1m]',
			]);
			expect(models).toEqual(expect.arrayContaining(['claude-opus-5-5', 'claude-sonnet-5-5']));
			expect(_readFileSync).not.toHaveBeenCalledWith(
				expect.stringContaining('published-floor.json'),
				expect.anything()
			);
			expect(models).not.toContain('chat-only-model');
		});

		it('should discover models from the per-surface catalog layout (shape B)', async () => {
			_readdirSync.mockReturnValue([
				'published-floor.json',
				'0f2b-9a1c-cc.json',
				'0f2b-9a1c-chat.json',
				'not-a-catalog.txt',
			]);
			mockReadFiles([
				['0f2b-9a1c-cc.json', catalogShapeB('cc', 'claude-opus-5-5', 'claude-haiku-5-5')],
				['0f2b-9a1c-chat.json', catalogShapeB('chat', 'chat-only-model')],
			]);
			await detectClaude();

			const models = await detector.discoverModels('claude-code');
			expect(models).toEqual(expect.arrayContaining(['claude-opus-5-5', 'claude-haiku-5-5']));
			expect(models).not.toContain('chat-only-model');
			expect(_readFileSync).not.toHaveBeenCalledWith(
				expect.stringContaining('published-floor.json'),
				expect.anything()
			);
			expect(_readFileSync).not.toHaveBeenCalledWith(
				expect.stringContaining('not-a-catalog.txt'),
				expect.anything()
			);
		});

		it('should read both catalog shapes side by side', async () => {
			_readdirSync.mockReturnValue(['published-abc123.json', '0f2b-9a1c-cc.json']);
			mockReadFiles([
				['published-abc123.json', catalogShapeA('claude-opus-5')],
				['0f2b-9a1c-cc.json', catalogShapeB('cc', 'claude-opus-5-5')],
			]);
			await detectClaude();

			const models = await detector.discoverModels('claude-code');
			expect(models).toEqual(expect.arrayContaining(['claude-opus-5', 'claude-opus-5-5']));
		});

		it('should surface models the user has run that the catalog does not list', async () => {
			_readdirSync.mockReturnValue(['published-abc123.json']);
			mockReadFiles([
				['published-abc123.json', catalogShapeA('claude-opus-5-5')],
				[
					'.claude.json',
					JSON.stringify({
						projects: {
							'/home/dev/a': { lastModelUsage: { 'claude-preview-9': { inputTokens: 1 } } },
							'/home/dev/b': { lastModelUsage: { 'claude-opus-5-5': { inputTokens: 2 } } },
						},
					}),
				],
			]);
			await detectClaude();

			const models = await detector.discoverModels('claude-code');
			expect(models).toContain('claude-preview-9');
			expect(models.filter((m) => m === 'claude-opus-5-5')).toHaveLength(1);
		});

		it('should not offer a model source model from the usage history as a Claude model', async () => {
			const bedrockArn = 'arn:aws:bedrock:us-east-1:1234:application-inference-profile/abc';
			mockReadFiles([
				[
					'.claude.json',
					JSON.stringify({
						projects: {
							'/w': {
								lastModelUsage: {
									'adverserial/cyberkimi': {},
									'qwen3:8b': {},
									'anthropic/claude-opus-5.5': {},
									'claude-preview-9': {},
									'us.anthropic.claude-opus-5-5-v1:0': {},
									[bedrockArn]: {},
								},
							},
						},
					}),
				],
				['stats-cache.json', JSON.stringify({ modelUsage: { 'kimi-k3.1-pro': {} } })],
			]);
			await detectClaude();

			const models = await detector.discoverModels('claude-code');
			expect(models).toEqual(
				expect.arrayContaining([
					'claude-preview-9',
					'us.anthropic.claude-opus-5-5-v1:0',
					bedrockArn,
				])
			);
			for (const id of [
				'adverserial/cyberkimi',
				'qwen3:8b',
				'anthropic/claude-opus-5.5',
				'kimi-k3.1-pro',
			]) {
				expect(models).not.toContain(id);
			}
		});

		it('should surface used models when there is no catalog at all', async () => {
			_readdirSync.mockImplementation(() => {
				throw new Error('ENOENT');
			});
			mockReadFiles([
				[
					'.claude.json',
					JSON.stringify({
						projects: { '/home/dev/a': { lastModelUsage: { 'claude-preview-9': {} } } },
					}),
				],
			]);
			await detectClaude();
			expect(await detector.discoverModels('claude-code')).toContain('claude-preview-9');
		});

		it('should keep catalog models when .claude.json is corrupt', async () => {
			_readdirSync.mockReturnValue(['published-abc123.json']);
			mockReadFiles([
				['published-abc123.json', catalogShapeA('claude-opus-5-5')],
				['.claude.json', '{ not json'],
			]);
			await detectClaude();
			expect(await detector.discoverModels('claude-code')).toContain('claude-opus-5-5');
		});

		it('should still read the legacy stats cache when a machine has one', async () => {
			mockReadFiles([
				[
					'stats-cache.json',
					JSON.stringify({ modelUsage: { 'claude-opus-4-1-20250805': { cost: 1 } } }),
				],
			]);
			await detectClaude();
			expect(await detector.discoverModels('claude-code')).toContain('claude-opus-4-1-20250805');
		});

		it('should read every source from CLAUDE_CONFIG_DIR when it is set', async () => {
			const configDir = path.resolve(path.sep, 'tmp', 'maestro-test-claude-account-b');
			await withEnv('CLAUDE_CONFIG_DIR', configDir, async () => {
				_readdirSync.mockImplementation((dir: fs.PathLike) => {
					if (String(dir) === path.join(configDir, 'cache', 'model-catalog')) {
						return ['published-abc123.json'] as unknown as fs.Dirent[];
					}
					throw new Error('ENOENT');
				});
				const exactFiles: Record<string, string> = {
					[path.join(configDir, 'cache', 'model-catalog', 'published-abc123.json')]:
						catalogShapeA('claude-account-b-model'),
					[path.join(configDir, '.claude.json')]: JSON.stringify({
						projects: { '/w': { lastModelUsage: { 'claude-account-b-preview': {} } } },
					}),
					[path.join(configDir, 'stats-cache.json')]: JSON.stringify({
						modelUsage: { 'claude-account-b-legacy': {} },
					}),
				};
				_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
					if (typeof filePath === 'string' && filePath in exactFiles) return exactFiles[filePath];
					throw new Error('ENOENT');
				});
				await detectClaude();
				const models = await detector.discoverModels('claude-code');
				expect(models).toEqual(
					expect.arrayContaining([
						'claude-account-b-model',
						'claude-account-b-preview',
						'claude-account-b-legacy',
					])
				);
				expect(_readFileSync).not.toHaveBeenCalledWith(
					path.join(os.homedir(), '.claude.json'),
					expect.anything()
				);
			});
		});

		it('should treat a blank CLAUDE_CONFIG_DIR as unset', async () => {
			await withEnv('CLAUDE_CONFIG_DIR', '  ', async () => {
				_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
					if (filePath === path.join(os.homedir(), '.claude.json')) {
						return JSON.stringify({
							projects: { '/w': { lastModelUsage: { 'claude-default-account': {} } } },
						});
					}
					throw new Error('ENOENT');
				});
				await detectClaude();
				expect(await detector.discoverModels('claude-code')).toContain('claude-default-account');
			});
		});

		it('should skip a corrupt catalog file without losing the others', async () => {
			_readdirSync.mockReturnValue(['published-broken.json', 'published-good.json']);
			mockReadFiles([
				['published-broken.json', '{ not json'],
				['published-good.json', catalogShapeA('claude-opus-5-5')],
			]);
			await detectClaude();
			expect(await detector.discoverModels('claude-code')).toContain('claude-opus-5-5');
		});

		it('should return aliases when no Claude Code state is on disk', async () => {
			_readFileSync.mockImplementation(() => {
				throw new Error('ENOENT');
			});
			await detectClaude();
			expect(await detector.discoverModels('claude-code')).toEqual([
				'fable',
				'sonnet',
				'opus',
				'haiku',
				'opus[1m]',
				'sonnet[1m]',
			]);
		});

		it('should discover models for Codex from models_cache.json', async () => {
			mockBinaries({ codex: '/usr/bin/codex', bash: '/bin/bash' });
			mockReadFiles([
				[
					'models_cache.json',
					JSON.stringify({
						models: [
							{ slug: 'gpt-5.4', visibility: 'list' },
							{ slug: 'gpt-5.3-codex', visibility: 'list' },
							{ slug: 'gpt-5.1-codex', visibility: 'hide' },
							{ slug: 'o4-mini', visibility: 'list' },
						],
					}),
				],
			]);
			detector.clearCache();
			await detector.detectAgents();

			const models = await detector.discoverModels('codex');
			expect(models).toEqual(expect.arrayContaining(['gpt-5.4', 'gpt-5.3-codex', 'o4-mini']));
			expect(models).not.toContain('gpt-5.1-codex');
			expect(logger.info).toHaveBeenCalledWith(
				expect.stringContaining('Discovered 3 models'),
				'AgentDetector',
				expect.any(Object)
			);
		});

		it('should return empty array when Codex models_cache.json is missing', async () => {
			mockBinaries({ codex: '/usr/bin/codex', bash: '/bin/bash' });
			_readFileSync.mockImplementation(() => {
				throw new Error('ENOENT');
			});
			detector.clearCache();
			await detector.detectAgents();
			expect(await detector.discoverModels('codex')).toEqual([]);
		});

		it('should answer the Codex catalogue with the description and priority it states', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'codex') {
					return { stdout: '/usr/bin/codex\n', stderr: '', exitCode: 0 };
				}
				if (binaryName === 'bash') {
					return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			const cacheData = JSON.stringify({
				models: [
					{ slug: 'gpt-6.1-sol', description: 'Latest workhorse model.', priority: 1 },
					{ slug: 'gpt-6-luna', visibility: 'list', priority: 4 },
					{ slug: 'gpt-reserve', visibility: 'hide', priority: 4 },
				],
			});
			_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
				if (typeof filePath === 'string' && filePath.includes('models_cache.json')) {
					return cacheData;
				}
				throw new Error('ENOENT');
			});

			detector.clearCache();
			await detector.detectAgents();

			// The same ids `discoverModels` lists, each with what the file states.
			expect(await detector.discoverModelCatalog('codex')).toEqual([
				{ id: 'gpt-6.1-sol', description: 'Latest workhorse model.', priority: 1 },
				{ id: 'gpt-6-luna', priority: 4 },
			]);
			// gpt-6-astra, the built-in high tier, is not in this catalogue. With no
			// Astra listed, Suggest guesses the medium tier's Sol for high.
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('Codex tier "high" maps to gpt-6-astra'),
				'AgentDetector',
				expect.objectContaining({ tier: 'high', slug: 'gpt-6-astra', replacement: 'gpt-6.1-sol' })
			);
		});

		it('should fall back to the static model options when a harness lists no models', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'droid') {
					return { stdout: '/usr/bin/droid\n', stderr: '', exitCode: 0 };
				}
				if (binaryName === 'bash') {
					return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			detector.clearCache();
			await detector.detectAgents();

			const catalog = await detector.discoverModelCatalog('factory-droid');
			expect(catalog).toEqual(
				expect.arrayContaining([{ id: 'claude-haiku-4-5-20251001' }, { id: 'gpt-5.1' }])
			);
			// The empty option is "the provider default", not a model.
			expect(catalog.some((model) => model.id === '')).toBe(false);
		});

		it('should answer an empty catalogue for a harness that is not installed', async () => {
			mockExecFileNoThrow.mockImplementation(async () => ({
				stdout: '',
				stderr: 'not found',
				exitCode: 1,
			}));

			detector.clearCache();
			await detector.detectAgents();

			expect(await detector.discoverModelCatalog('factory-droid')).toEqual([]);
		});

		/** Make one harness resolve, answering its listing command with `listing`. */
		const mockHarness = (
			binary: string,
			listing?: { args: string[]; stdout?: string; stderr?: string; exitCode?: number }
		) => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (args[0] === binary) return { stdout: `/usr/bin/${binary}\n`, stderr: '', exitCode: 0 };
				if (args[0] === 'bash') return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				if (listing && cmd === `/usr/bin/${binary}` && args.join(' ') === listing.args.join(' ')) {
					return {
						stdout: listing.stdout ?? '',
						stderr: listing.stderr ?? '',
						exitCode: listing.exitCode ?? 0,
					};
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});
		};

		it('should discover Pi models from `pi --list-models`, which prints to stderr', async () => {
			mockHarness('pi', {
				args: ['--list-models'],
				stderr: [
					'provider   model              context  max-out  thinking  images',
					'anthropic  claude-opus-5-5    1M       128K     yes       yes',
					'openai     gpt-6.1-sol        400K     128K     yes       yes',
				].join('\n'),
			});
			detector.clearCache();
			await detector.detectAgents();

			expect(await detector.discoverModels('pi')).toEqual([
				'anthropic/claude-opus-5-5',
				'openai/gpt-6.1-sol',
			]);
			// Stdin is closed and the listing is bounded, so the call cannot hang.
			expect(mockExecFileNoThrow).toHaveBeenCalledWith(
				'/usr/bin/pi',
				['--list-models'],
				undefined,
				expect.objectContaining({ input: '', timeout: expect.any(Number) })
			);
		});

		it('should discover Factory Droid models from its exec help, without `auto` or deprecated rows', async () => {
			mockHarness('droid', {
				args: ['exec', '--help'],
				stdout: [
					'Available Models:',
					'  auto                         Auto Model',
					'  claude-opus-5-5              Opus 5.5 (default)',
					'  gpt-5.4-mini-fast            GPT-5.4 Mini Fast Mode [Deprecated]',
					'',
					'Custom Models:',
					'  custom:My-Local-Qwen-0       My Local Qwen',
				].join('\n'),
			});
			detector.clearCache();
			await detector.detectAgents();

			expect(await detector.discoverModels('factory-droid')).toEqual([
				'claude-opus-5-5',
				'custom:My-Local-Qwen-0',
			]);
		});

		it('should not cache an empty Factory Droid listing, so the next call retries', async () => {
			mockHarness('droid', { args: ['exec', '--help'], exitCode: 1 });
			detector.clearCache();
			await detector.detectAgents();

			expect(await detector.discoverModels('factory-droid')).toEqual([]);
			mockHarness('droid', {
				args: ['exec', '--help'],
				stdout: 'Available Models:\n  glm-5.3                      GLM-5.3\n',
			});
			expect(await detector.discoverModels('factory-droid')).toEqual(['glm-5.3']);
		});

		it("should discover Qwen Code models from this machine's settings.json", async () => {
			mockHarness('qwen');
			_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
				if (String(filePath).endsWith(path.join('.qwen', 'settings.json'))) {
					return JSON.stringify({
						model: { name: 'qwen3-coder-plus' },
						modelProviders: { openai: [{ id: 'gpt-6.1' }] },
					});
				}
				throw new Error('ENOENT');
			});
			detector.clearCache();
			await detector.detectAgents();

			expect(await detector.discoverModels('qwen3-coder')).toEqual([
				'qwen3-coder-plus',
				'gpt-6.1',
				'coder-model',
			]);
			// Never `qwen models`, which Qwen Code would run as a prompt.
			expect(mockExecFileNoThrow).not.toHaveBeenCalledWith(
				'/usr/bin/qwen',
				expect.arrayContaining(['models']),
				expect.anything(),
				expect.anything()
			);
		});

		it("should discover Hermes models from this machine's config.yaml and picker cache", async () => {
			mockHarness('hermes');
			_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
				const file = String(filePath);
				if (file.endsWith('config.yaml')) {
					return 'model:\n  default: anthropic/claude-opus-5.5\n  provider: openrouter\n';
				}
				if (file.endsWith('provider_models_cache.json')) {
					return JSON.stringify({ openrouter: { models: ['openai/gpt-6.1'] } });
				}
				throw new Error('ENOENT');
			});
			detector.clearCache();
			await detector.detectAgents();

			expect(await detector.discoverModels('hermes')).toEqual([
				'anthropic/claude-opus-5.5',
				'openai/gpt-6.1',
			]);
		});

		it('should return empty array for unavailable agents', async () => {
			expect(await detector.discoverModels('openai-codex')).toEqual([]);
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('not available'),
				'AgentDetector'
			);
		});

		it('should return empty array for unknown agents', async () => {
			expect(await detector.discoverModels('unknown-agent')).toEqual([]);
		});

		it('should discover models for OpenCode', async () => {
			expect(await detector.discoverModels('opencode')).toEqual([
				'opencode/gpt-5-nano',
				'opencode/grok-code',
				'ollama/qwen3:8b',
			]);
			expect(logger.info).toHaveBeenCalledWith(
				expect.stringContaining('Discovered 3 models'),
				'AgentDetector',
				expect.any(Object)
			);
		});

		it('should cache model discovery results', async () => {
			const models1 = await detector.discoverModels('opencode');
			mockExecFileNoThrow.mockClear();
			expect(await detector.discoverModels('opencode')).toEqual(models1);
			expect(mockExecFileNoThrow).not.toHaveBeenCalledWith(
				'/usr/bin/opencode',
				['models'],
				undefined,
				expect.any(Object)
			);
			expect(logger.debug).toHaveBeenCalledWith(
				expect.stringContaining('Returning cached models'),
				'AgentDetector'
			);
		});

		it('should bypass cache when forceRefresh is true', async () => {
			await detector.discoverModels('opencode');
			mockExecFileNoThrow.mockClear();
			mockOpenCodeWithModels(ok('new-model/fresh\n'));
			expect(await detector.discoverModels('opencode', true)).toEqual(['new-model/fresh']);
			expect(mockExecFileNoThrow).toHaveBeenCalledWith(
				'/usr/bin/opencode',
				['models'],
				undefined,
				expect.any(Object)
			);
		});

		it.each([
			['model discovery command failure', notFound('command failed'), [], true],
			['empty model list', ok(''), [], false],
			[
				'empty lines in model output',
				ok('\n  \nmodel1\n\nmodel2\n  \n'),
				['model1', 'model2'],
				false,
			],
		])('should handle %s', async (_label, modelsResult, expected, expectWarn) => {
			mockOpenCodeWithModels(modelsResult);
			detector.clearCache();
			detector.clearModelCache();
			await detector.detectAgents();
			expect(await detector.discoverModels('opencode')).toEqual(expected);
			if (expectWarn) {
				expect(logger.warn).toHaveBeenCalledWith(
					expect.stringContaining('CLI model discovery failed'),
					'AgentDetector',
					expect.any(Object)
				);
			}
		});

		it('should discover models for Oh My Pi from omp models --json', async () => {
			mockBinaries({ omp: '/usr/bin/omp' }, (cmd, args) =>
				cmd === '/usr/bin/omp' && args[0] === 'models' && args[1] === '--json'
					? ok(
							JSON.stringify({
								models: [
									{ id: 'claude-opus-4-8', selector: 'anthropic/claude-opus-4-8' },
									{ id: 'gpt-5.2', selector: 'openai-codex/gpt-5.2' },
									{ id: 'gpt-5.2', selector: 'openai-codex/gpt-5.2' },
								],
							})
						)
					: undefined
			);
			detector.clearCache();
			detector.clearModelCache();
			await detector.detectAgents();
			expect(await detector.discoverModels('omp')).toEqual([
				'anthropic/claude-opus-4-8',
				'openai-codex/gpt-5.2',
			]);
		});

		it('runs omp model discovery with the prime env, not the shared expanded env', async () => {
			await withPlatform('linux', () =>
				withEnv('PATH', '/inherited/only', async () => {
					mockBinaries({ omp: '/usr/bin/omp' }, (cmd, args) =>
						cmd === '/usr/bin/omp' && args[0] === 'models' && args[1] === '--json'
							? ok(JSON.stringify({ models: [{ selector: 'anthropic/claude-opus-4-8' }] }))
							: undefined
					);
					detector.clearCache();
					detector.clearModelCache();
					await detector.detectAgents();
					await detector.discoverModels('omp');
					const discoveryCall = mockExecFileNoThrow.mock.calls.find(
						(call) =>
							call[0] === '/usr/bin/omp' && call[1][0] === 'models' && call[1][1] === '--json'
					);
					expect(discoveryCall).toBeDefined();
					const pathEntries = ((discoveryCall![3] as NodeJS.ProcessEnv)?.PATH ?? '').split(
						path.delimiter
					);
					expect(pathEntries[0]).toBe(path.dirname('/usr/bin/omp'));
					expect(pathEntries).toContain(`${os.homedir()}/.bun/bin`);
				})
			);
		});

		it('does not cache a transient empty omp discovery failure', async () => {
			let attempt = 0;
			mockBinaries({ omp: '/usr/bin/omp' }, (cmd, args) => {
				if (cmd === '/usr/bin/omp' && args[0] === 'models' && args[1] === '--json') {
					attempt += 1;
					return attempt === 1
						? notFound('transient failure')
						: ok(JSON.stringify({ models: [{ selector: 'anthropic/claude-opus-4-8' }] }));
				}
				return undefined;
			});
			detector.clearCache();
			detector.clearModelCache();
			await detector.detectAgents();
			expect(await detector.discoverModels('omp')).toEqual([]);
			expect(await detector.discoverModels('omp')).toEqual(['anthropic/claude-opus-4-8']);
		});
	});

	describe('OpenCode batch mode configuration', () => {
		beforeEach(() => {
			mockBinaries({ opencode: '/usr/bin/opencode' });
		});

		it('should use batchModePrefix with run subcommand for batch mode (YOLO mode)', async () => {
			const opencode = (await detector.detectAgents()).find((a) => a.id === 'opencode');
			expect(opencode?.batchModePrefix).toEqual(['run']);
			expect(opencode?.promptArgs).toBeUndefined();
		});

		it('should not have noPromptSeparator so -- separator prevents prompt misparse (#527)', async () => {
			const opencode = (await detector.detectAgents()).find((a) => a.id === 'opencode');
			expect(opencode?.noPromptSeparator).toBeUndefined();
		});

		it('should have correct jsonOutputArgs for JSON streaming', async () => {
			const opencode = (await detector.detectAgents()).find((a) => a.id === 'opencode');
			expect(opencode?.jsonOutputArgs).toEqual(['--format', 'json', '--thinking']);
		});
	});

	describe('model cache TTL', () => {
		it('should invalidate model cache after TTL expires', async () => {
			vi.useFakeTimers();
			try {
				mockBinaries({ opencode: '/usr/bin/opencode' }, (cmd, args) =>
					cmd === '/usr/bin/opencode' && args[0] === 'models' ? ok('initial-model\n') : undefined
				);
				const shortTtlDetector = new AgentDetector(100);
				await shortTtlDetector.detectAgents();

				expect(await shortTtlDetector.discoverModels('opencode')).toEqual(['initial-model']);
				mockExecFileNoThrow.mockClear();
				expect(await shortTtlDetector.discoverModels('opencode')).toEqual(['initial-model']);
				expect(mockExecFileNoThrow).not.toHaveBeenCalledWith(
					'/usr/bin/opencode',
					['models'],
					undefined,
					expect.any(Object)
				);

				vi.advanceTimersByTime(150);
				mockBinaries({}, (cmd, args) =>
					cmd === '/usr/bin/opencode' && args[0] === 'models'
						? ok('new-model-after-ttl\n')
						: undefined
				);
				expect(await shortTtlDetector.discoverModels('opencode')).toEqual(['new-model-after-ttl']);
				expect(mockExecFileNoThrow).toHaveBeenCalledWith(
					'/usr/bin/opencode',
					['models'],
					undefined,
					expect.any(Object)
				);
			} finally {
				vi.useRealTimers();
			}
		});

		it('should accept custom cache TTL in constructor', () => {
			expect(new AgentDetector(60000)).toBeDefined();
		});
	});

	describe('clearModelCache', () => {
		beforeEach(async () => {
			mockBinaries({ opencode: '/usr/bin/opencode' }, (cmd, args) =>
				cmd === '/usr/bin/opencode' && args[0] === 'models' ? ok('model1\nmodel2\n') : undefined
			);
			await detector.detectAgents();
		});

		it.each([
			['cache for a specific agent', 'opencode', 'new-model'],
			['all model caches when called without agentId', undefined, 'refreshed-model'],
		])('should clear %s', async (_label, agentId, refreshedModel) => {
			await detector.discoverModels('opencode');
			detector.clearModelCache(agentId);
			mockExecFileNoThrow.mockClear();
			mockBinaries({}, (cmd, args) =>
				cmd === '/usr/bin/opencode' && args[0] === 'models' ? ok(`${refreshedModel}\n`) : undefined
			);
			expect(await detector.discoverModels('opencode')).toEqual([refreshedModel]);
			expect(mockExecFileNoThrow).toHaveBeenCalledWith(
				'/usr/bin/opencode',
				['models'],
				undefined,
				expect.any(Object)
			);
		});
	});

	describe('antigravity model and effort discovery', () => {
		// Verbatim shape of `agy models` on agy 1.5.14 (trimmed).
		const AGY_MODELS = [
			'Fetching available models...',
			'gemini-4-neon-high\tGemini 4 Neon (High)',
			'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
			'gemini-4-neon-low\tGemini 4 Neon (Low)',
			'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
			'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
			'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
			'',
		].join('\n');
		// A catalogue whose effort union differs from the static fallback menu.
		const CARBON_ONLY = 'gemini-4-carbon-low\tC\ngemini-4-carbon-high\tC\n';
		let modelsCalls = 0;

		beforeEach(async () => {
			modelsCalls = 0;
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (args[0] === 'agy') return { stdout: '/usr/bin/agy\n', stderr: '', exitCode: 0 };
				if (args[0] === 'bash') return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				if (cmd === '/usr/bin/agy' && args[0] === 'models') {
					modelsCalls++;
					return { stdout: AGY_MODELS, stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});
			await detector.detectAgents();
		});

		it('lists base models from `agy models`, without the heading or labels', async () => {
			expect(await detector.discoverModels('antigravity', true)).toEqual([
				'gemini-4-neon',
				'gemini-4-carbon',
				'gemini-pro-orchestrator-neon',
				'gpt-oss-120b',
			]);
		});

		it('offers every effort any model lists, in ladder order, with the default first', async () => {
			expect(await detector.discoverConfigOptions('antigravity', 'effort', true)).toEqual([
				'',
				'low',
				'medium',
				'high',
				'xhigh',
			]);
		});

		it('reads `agy models` once for both the model and effort menus', async () => {
			await detector.discoverModels('antigravity', true);
			await detector.discoverConfigOptions('antigravity', 'effort');
			expect(modelsCalls).toBe(1);
		});

		it('falls back to the static effort options when `agy models` fails', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) =>
				cmd === '/usr/bin/agy' && args[0] === 'models'
					? { stdout: '', stderr: 'You are not logged into Antigravity.', exitCode: 1 }
					: { stdout: '', stderr: '', exitCode: 1 }
			);
			expect(await detector.discoverModels('antigravity', true)).toEqual([]);
			expect(await detector.discoverConfigOptions('antigravity', 'effort', true)).toEqual([
				'',
				'low',
				'medium',
				'high',
				'xhigh',
			]);
		});

		it('retries a failed `agy models` on the next ordinary request instead of caching it', async () => {
			let signedIn = false;
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (cmd !== '/usr/bin/agy' || args[0] !== 'models') {
					return { stdout: '', stderr: '', exitCode: 1 };
				}
				modelsCalls++;
				return signedIn
					? { stdout: CARBON_ONLY, stderr: '', exitCode: 0 }
					: { stdout: '', stderr: 'You are not logged into Antigravity.', exitCode: 1 };
			});
			expect(await detector.discoverModels('antigravity', true)).toEqual([]);
			expect(await detector.discoverConfigOptions('antigravity', 'effort')).toEqual([
				'',
				'low',
				'medium',
				'high',
				'xhigh',
			]);
			signedIn = true;
			expect(await detector.discoverModels('antigravity')).toEqual(['gemini-4-carbon']);
			// Differs from the static fallback, so this proves the menu recovered.
			expect(await detector.discoverConfigOptions('antigravity', 'effort')).toEqual([
				'',
				'low',
				'high',
			]);
		});

		it('re-reads an expired catalogue and does not keep it when the re-read fails', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			try {
				let ok = true;
				let stdout = AGY_MODELS;
				mockExecFileNoThrow.mockImplementation(async (cmd, args) =>
					cmd === '/usr/bin/agy' && args[0] === 'models'
						? ok
							? { stdout, stderr: '', exitCode: 0 }
							: { stdout: '', stderr: 'offline', exitCode: 1 }
						: { stdout: '', stderr: '', exitCode: 1 }
				);
				await detector.discoverModels('antigravity', true);
				vi.setSystemTime(Date.now() + 60 * 60 * 1000);
				ok = false;
				expect(await detector.discoverModels('antigravity')).toEqual([]);
				expect(await detector.discoverConfigOptions('antigravity', 'effort')).toEqual([
					'',
					'low',
					'medium',
					'high',
					'xhigh',
				]);
				ok = true;
				stdout = CARBON_ONLY;
				expect(await detector.discoverModels('antigravity')).toEqual(['gemini-4-carbon']);
				expect(await detector.discoverConfigOptions('antigravity', 'effort')).toEqual([
					'',
					'low',
					'high',
				]);
			} finally {
				vi.useRealTimers();
			}
		});

		it('expires each menu with the catalogue it was derived from', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			try {
				let stdout = AGY_MODELS;
				mockExecFileNoThrow.mockImplementation(async (cmd, args) =>
					cmd === '/usr/bin/agy' && args[0] === 'models'
						? { stdout, stderr: '', exitCode: 0 }
						: { stdout: '', stderr: '', exitCode: 1 }
				);
				const start = Date.now();
				await detector.discoverModels('antigravity', true);
				// The effort menu is derived just before the catalogue expires...
				vi.setSystemTime(start + 4 * 60 * 1000 + 59 * 1000);
				expect(await detector.discoverConfigOptions('antigravity', 'effort')).toContain('xhigh');
				// ...and the model menu loads a newer catalogue just after.
				vi.setSystemTime(start + 5 * 60 * 1000 + 1000);
				stdout = CARBON_ONLY;
				expect(await detector.discoverModels('antigravity')).toEqual(['gemini-4-carbon']);
				expect(await detector.discoverConfigOptions('antigravity', 'effort')).toEqual([
					'',
					'low',
					'high',
				]);
			} finally {
				vi.useRealTimers();
			}
		});

		it('shares one `agy models` read and drops a read a refresh overtook', async () => {
			const pending: Array<(stdout: string) => void> = [];
			mockExecFileNoThrow.mockImplementation((cmd, args) =>
				cmd === '/usr/bin/agy' && args[0] === 'models'
					? new Promise((resolve) => {
							modelsCalls++;
							pending.push((stdout) => resolve({ stdout, stderr: '', exitCode: 0 }));
						})
					: Promise.resolve({ stdout: '', stderr: '', exitCode: 1 })
			);
			detector.clearModelCache('antigravity');
			const staleEffort = detector.discoverConfigOptions('antigravity', 'effort');
			const staleModels = detector.discoverModels('antigravity');
			await vi.waitFor(() => expect(pending).toHaveLength(1));
			expect(modelsCalls).toBe(1);
			// A forced refresh starts while the first read is still out.
			const fresh = detector.discoverModels('antigravity', true);
			await vi.waitFor(() => expect(pending).toHaveLength(2));
			pending[1]('gemini-4-carbon-low\tC\ngemini-4-carbon-high\tC\n');
			expect(await fresh).toEqual(['gemini-4-carbon']);
			pending[0](AGY_MODELS);
			await staleEffort;
			await staleModels;
			// The overtaken read neither replaced the catalogue nor cached its menus.
			expect(await detector.discoverModels('antigravity')).toEqual(['gemini-4-carbon']);
			expect(await detector.discoverConfigOptions('antigravity', 'effort')).toEqual([
				'',
				'low',
				'high',
			]);
		});

		it('refreshes the effort menu with the models when either is forced', async () => {
			let stdout = AGY_MODELS;
			mockExecFileNoThrow.mockImplementation(async (cmd, args) =>
				cmd === '/usr/bin/agy' && args[0] === 'models'
					? { stdout, stderr: '', exitCode: 0 }
					: { stdout: '', stderr: '', exitCode: 1 }
			);
			await detector.discoverModels('antigravity', true);
			expect(await detector.discoverConfigOptions('antigravity', 'effort')).toContain('xhigh');
			stdout = 'gemini-4-carbon-low\tC\ngemini-4-carbon-high\tC\n';
			expect(await detector.discoverModels('antigravity', true)).toEqual(['gemini-4-carbon']);
			expect(await detector.discoverConfigOptions('antigravity', 'effort')).toEqual([
				'',
				'low',
				'high',
			]);
		});
	});

	describe('discoverConfigOptions', () => {
		describe('OpenCode effort levels', () => {
			beforeEach(() => clearOpenCodeEffortCache());

			const catalogue = JSON.stringify({
				data: [
					{ providerID: 'synthetic', id: 'ergo', variants: [{ id: 'low' }, { id: 'max' }] },
					{ providerID: 'ollama', id: 'gemma4:latest', variants: [] },
				],
			});

			const mockOpenCode = (version: string, readCatalogue: () => string) =>
				mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
					if (args[0] === 'opencode') {
						return { stdout: '/usr/bin/opencode\n', stderr: '', exitCode: 0 };
					}
					if (cmd === '/usr/bin/opencode' && args[0] === '--version') {
						return { stdout: version, stderr: '', exitCode: 0 };
					}
					if (cmd === '/usr/bin/opencode' && (args[0] === 'api' || args[1] === '--verbose')) {
						return { stdout: readCatalogue(), stderr: '', exitCode: 0 };
					}
					return { stdout: '', stderr: 'not found', exitCode: 1 };
				});

			it('offers the variants of the chosen model only', async () => {
				mockOpenCode('opencode v2.5.1\n', () => catalogue);
				const levels = (model?: string) =>
					detector.discoverConfigOptions('opencode', 'reasoningEffort', false, undefined, model);

				expect(await levels('synthetic/ergo')).toEqual(['', 'low', 'max']);
				expect(await levels('synthetic/ergo#max')).toEqual(['', 'low', 'max']);
				expect(await levels('ollama/gemma4:latest')).toEqual([]);
				expect(await levels(undefined)).toEqual([]);
			});

			it('asks again when the catalogue did not list the model yet', async () => {
				let answer = '{"data":[]}';
				mockOpenCode('opencode v2.5.1\n', () => answer);
				const levels = () =>
					detector.discoverConfigOptions(
						'opencode',
						'reasoningEffort',
						false,
						undefined,
						'synthetic/ergo'
					);

				expect(await levels()).toEqual([]);
				answer = catalogue;
				expect(await levels()).toEqual(['', 'low', 'max']);
			});

			it('offers the variants a 1.x install lists', async () => {
				mockOpenCode(
					'1.17.13\n',
					() => `synthetic/ergo\n${JSON.stringify({ variants: { low: {}, max: {} } }, null, 2)}\n`
				);
				expect(
					await detector.discoverConfigOptions(
						'opencode',
						'reasoningEffort',
						false,
						undefined,
						'synthetic/ergo'
					)
				).toEqual(['', 'low', 'max']);
			});

			it('offers nothing before 1.1.1, which has no way to take a level', async () => {
				mockOpenCode('1.1.0\n', () => catalogue);
				expect(
					await detector.discoverConfigOptions(
						'opencode',
						'reasoningEffort',
						false,
						undefined,
						'synthetic/ergo'
					)
				).toEqual([]);
			});

			it('re-reads the levels after a forced model discovery', async () => {
				let answer = catalogue;
				mockOpenCode('opencode v2.5.1\n', () => answer);
				const levels = () =>
					detector.discoverConfigOptions(
						'opencode',
						'reasoningEffort',
						false,
						undefined,
						'synthetic/ergo'
					);

				expect(await levels()).toEqual(['', 'low', 'max']);
				answer = catalogue.replace('"max"', '"high"');
				await detector.discoverModels('opencode');
				expect(await levels()).toEqual(['', 'low', 'max']);
				await detector.discoverModels('opencode', true);
				expect(await levels()).toEqual(['', 'low', 'high']);
			});
		});

		it.each([
			[
				'from --help output',
				'  --effort <level>                                  Effort level for the current session (low, medium, high, max)\n',
				undefined,
				['', 'low', 'medium', 'high', 'max'],
			],
			[
				'from the validation probe when --help drops the parenthetical',
				'  --effort <level>                                  Effort level for the current session\n',
				{
					stdout: '',
					stderr:
						"error: option '--effort <level>' argument '__maestro_probe__' is invalid. It must be one of: low, medium, high, xhigh, max\n",
					exitCode: 1,
				},
				['', 'low', 'medium', 'high', 'xhigh', 'max'],
			],
			[
				'from the probe warning (exit 0, no parenthetical in --help)',
				'  --effort <level>                                  Effort level for the current session\n',
				{
					stdout: 'claude-code/2.0.0\n',
					stderr:
						"Warning: Unknown --effort value '__maestro_probe__' - ignoring it and using the default effort. Valid values: low, medium, high, xhigh, max.\n",
					exitCode: 0,
				},
				['', 'low', 'medium', 'high', 'xhigh', 'max'],
			],
			[
				'via static fallback when every discovery path fails',
				'  --effort <level>   Set the reasoning budget for this run\n',
				{
					stdout: 'claude-code/3.0.0\n',
					stderr: "Ignoring unrecognized --effort '__maestro_probe__'.\n",
					exitCode: 0,
				},
				['', 'low', 'medium', 'high', 'xhigh', 'max'],
			],
		])(
			'should discover Claude effort levels %s',
			async (_label, helpStdout, effortRes, expected) => {
				mockBinaries({ claude: '/usr/bin/claude', bash: '/bin/bash' }, (cmd, args) => {
					if (cmd === '/usr/bin/claude' && args[0] === '--help') return ok(helpStdout);
					if (cmd === '/usr/bin/claude' && args[0] === '--effort' && effortRes) return effortRes;
					return undefined;
				});
				detector.clearCache();
				await detector.detectAgents();
				expect(await detector.discoverConfigOptions('claude-code', 'effort')).toEqual(expected);
			}
		);

		it('should discover reasoning levels for Codex from models_cache.json', async () => {
			mockBinaries({ codex: '/usr/bin/codex', bash: '/bin/bash' });
			const cacheData = JSON.stringify({
				models: [
					{
						slug: 'gpt-5.4',
						visibility: 'list',
						supported_reasoning_levels: [
							{ effort: 'low' },
							{ effort: 'medium' },
							{ effort: 'high' },
							{ effort: 'xhigh' },
						],
					},
					{
						slug: 'gpt-5.1-codex-mini',
						visibility: 'list',
						supported_reasoning_levels: [
							{ effort: 'minimal' },
							{ effort: 'low' },
							{ effort: 'medium' },
						],
					},
					{
						slug: 'gpt-5.1-codex',
						visibility: 'hide',
						supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }],
					},
				],
			});
			_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
				if (typeof filePath === 'string' && filePath.includes('models_cache.json'))
					return cacheData;
				throw new Error('ENOENT');
			});
			detector.clearCache();
			await detector.detectAgents();
			expect(await detector.discoverConfigOptions('codex', 'reasoningEffort')).toEqual([
				'',
				'minimal',
				'low',
				'medium',
				'high',
				'xhigh',
			]);
		});

		it('falls back to static Codex reasoning levels when models_cache.json is missing', async () => {
			mockBinaries({ codex: '/usr/bin/codex', bash: '/bin/bash' });
			_readFileSync.mockImplementation(() => {
				throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
			});
			detector.clearCache();
			await detector.detectAgents();
			expect(await detector.discoverConfigOptions('codex', 'reasoningEffort')).toEqual([
				'',
				'low',
				'medium',
				'high',
				'xhigh',
				'max',
				'ultra',
			]);
			expect(logger.debug).toHaveBeenCalledWith(
				'Could not read Codex models_cache.json for config option discovery',
				'AgentDetector'
			);
		});

		it('should fall back to static options for select config options without dynamic discovery', async () => {
			mockBinaries({ copilot: '/usr/bin/copilot', bash: '/bin/bash' });
			detector.clearCache();
			await detector.detectAgents();
			expect(await detector.discoverConfigOptions('copilot-cli', 'reasoningEffort')).toEqual([
				'',
				'low',
				'medium',
				'high',
				'xhigh',
			]);
		});

		it('should return empty array for unsupported option keys', async () => {
			mockBinaries({ claude: '/usr/bin/claude', bash: '/bin/bash' });
			detector.clearCache();
			await detector.detectAgents();
			expect(await detector.discoverConfigOptions('claude-code', 'nonexistent')).toEqual([]);
		});

		it('should return empty for unavailable agents', async () => {
			expect(await detector.discoverConfigOptions('nonexistent-agent', 'effort')).toEqual([]);
		});

		it('should cache config option results', async () => {
			mockBinaries({ claude: '/usr/bin/claude', bash: '/bin/bash' }, (cmd, args) =>
				cmd === '/usr/bin/claude' && args[0] === '--help'
					? ok(
							'  --effort <level>                                  Effort level for the current session (low, medium, high, max)\n'
						)
					: undefined
			);
			detector.clearCache();
			await detector.detectAgents();
			const options1 = await detector.discoverConfigOptions('claude-code', 'effort');
			mockExecFileNoThrow.mockClear();
			expect(await detector.discoverConfigOptions('claude-code', 'effort')).toEqual(options1);
			expect(mockExecFileNoThrow).not.toHaveBeenCalledWith(
				'/usr/bin/claude',
				['--help'],
				undefined,
				expect.any(Object)
			);
		});
	});
});
