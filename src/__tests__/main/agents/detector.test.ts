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

vi.mock('../../../main/utils/logger', () => ({
	logger: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
	},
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
				capabilities: {
					supportsResume: false,
					supportsReadOnlyMode: false,
					supportsJsonOutput: false,
					supportsSessionId: false,
					supportsImageInput: false,
					supportsImageInputOnResume: false,
					supportsSlashCommands: false,
					supportsSessionStorage: false,
					supportsCostTracking: false,
					supportsUsageStats: false,
					supportsBatchMode: false,
					supportsStreaming: false,
					supportsResultMessages: false,
				},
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
				capabilities: {
					supportsResume: true,
					supportsReadOnlyMode: false,
					supportsJsonOutput: true,
					supportsSessionId: true,
					supportsImageInput: false,
					supportsImageInputOnResume: false,
					supportsSlashCommands: false,
					supportsSessionStorage: false,
					supportsCostTracking: false,
					supportsUsageStats: false,
					supportsBatchMode: false,
					supportsStreaming: true,
					supportsResultMessages: false,
					supportsModelSelection: false,
				},
			};
			expect(config.customPath).toBe('/custom/path');
			expect(config.requiresPty).toBe(true);
			expect(config.hidden).toBe(true);
			expect(config.defaultEnvVars).toEqual({ TEST_VAR: 'test-value' });
			expect(config.capabilities.supportsResume).toBe(true);
		});

		it('should export AgentCapabilities interface', () => {
			const capabilities: AgentCapabilities = {
				supportsResume: true,
				supportsReadOnlyMode: true,
				supportsJsonOutput: true,
				supportsSessionId: true,
				supportsImageInput: true,
				supportsImageInputOnResume: true,
				supportsSlashCommands: true,
				supportsSessionStorage: true,
				supportsCostTracking: true,
				supportsUsageStats: true,
				supportsBatchMode: true,
				supportsStreaming: true,
				supportsResultMessages: true,
				supportsModelSelection: true,
			};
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
			// Model config option that only adds args when value is non-empty
			const option: AgentConfigOption = {
				key: 'model',
				type: 'text',
				label: 'Model',
				description: 'Model to use',
				default: '',
				argBuilder: (value: string) => {
					if (value && value.trim()) {
						return ['--model', value.trim()];
					}
					return [];
				},
			};
			// When model is empty, no args should be added
			expect(option.argBuilder!('')).toEqual([]);
			expect(option.argBuilder!('  ')).toEqual([]);
			// When model is specified, add --model arg
			expect(option.argBuilder!('ollama/qwen3:8b')).toEqual(['--model', 'ollama/qwen3:8b']);
			expect(option.argBuilder!('anthropic/claude-sonnet-4-20250514')).toEqual([
				'--model',
				'anthropic/claude-sonnet-4-20250514',
			]);
			// Trim whitespace from value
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
			// First detection - cache the result
			mockExecFileNoThrow.mockResolvedValue({ stdout: '/usr/bin/bash\n', stderr: '', exitCode: 0 });
			await detector.detectAgents();
			const initialCallCount = mockExecFileNoThrow.mock.calls.length;

			// Set custom paths - should clear cache
			detector.setCustomPaths({ 'claude-code': '/custom/claude' });

			// Detect again - should re-detect since cache was cleared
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
			expect(paths1).not.toBe(paths2); // Different object references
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
			mockExecFileNoThrow.mockResolvedValue({ stdout: '/usr/bin/bash\n', stderr: '', exitCode: 0 });

			const result1 = await detector.detectAgents();
			const callCount = mockExecFileNoThrow.mock.calls.length;

			const result2 = await detector.detectAgents();
			expect(result2).toBe(result1); // Same reference
			expect(mockExecFileNoThrow.mock.calls.length).toBe(callCount); // No additional calls
		});

		it('should detect all defined agent types', async () => {
			mockExecFileNoThrow.mockResolvedValue({
				stdout: '/usr/bin/found\n',
				stderr: '',
				exitCode: 0,
			});

			const agents = await detector.detectAgents();

			expect(agents.length).toBe(getAgentIds().length);

			const agentIds = agents.map((a) => a.id);
			expect(agentIds).toContain('terminal');
			expect(agentIds).toContain('claude-code');
			expect(agentIds).toContain('codex');
			expect(agentIds).toContain('gemini-cli');
			expect(agentIds).toContain('antigravity');
			expect(agentIds).toContain('qwen3-coder');
			expect(agentIds).toContain('hermes');
			expect(agentIds).toContain('pi');
			expect(agentIds).toContain('opencode');
			expect(agentIds).toContain('factory-droid');
			expect(agentIds).toContain('copilot-cli');
		});

		it('should mark agents as available when binary is found', async () => {
			mockExecFileNoThrow.mockResolvedValue({
				stdout: '/usr/bin/claude\n',
				stderr: '',
				exitCode: 0,
			});

			const agents = await detector.detectAgents();
			const claudeAgent = agents.find((a) => a.id === 'claude-code');

			expect(claudeAgent?.available).toBe(true);
			expect(claudeAgent?.path).toBe('/usr/bin/claude');
		});

		it('should mark agents as unavailable when binary is not found', async () => {
			mockExecFileNoThrow.mockResolvedValue({ stdout: '', stderr: 'not found', exitCode: 1 });

			const agents = await detector.detectAgents();
			const codexAgent = agents.find((a) => a.id === 'codex');

			expect(codexAgent?.available).toBe(false);
			expect(codexAgent?.path).toBeUndefined();
		});

		it('should handle mixed availability', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				const terminalBinary = process.platform === 'win32' ? 'powershell.exe' : 'bash';
				if (binaryName === terminalBinary || binaryName === 'claude' || binaryName === 'hermes') {
					return { stdout: `/usr/bin/${binaryName}\n`, stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			const agents = await detector.detectAgents();

			expect(agents.find((a) => a.id === 'terminal')?.available).toBe(true);
			expect(agents.find((a) => a.id === 'claude-code')?.available).toBe(true);
			expect(agents.find((a) => a.id === 'hermes')?.available).toBe(true);
			expect(agents.find((a) => a.id === 'codex')?.available).toBe(false);
			expect(agents.find((a) => a.id === 'pi')?.available).toBe(false);
		});

		it('warms the default-identity omp catalog when omp detection succeeds', async () => {
			// When omp is detected, the detector fires a non-blocking prime of the
			// default-identity context-window catalog so a user's first prompt
			// already has the real per-turn window (killing the cold-start race
			// against the spawn-time prime cap). It must run with the expanded env
			// and the binary's own dir first on PATH (so a bun-based omp resolves
			// its co-located runtime), under the default-identity key.
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (args[0] === 'omp') {
					return { stdout: '/usr/bin/omp\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			await detector.detectAgents();

			expect(primeOmpModelCatalog).toHaveBeenCalledTimes(1);
			const [command, env, key] = vi.mocked(primeOmpModelCatalog).mock.calls[0];
			// Primed against the resolved omp binary...
			expect(command).toBe('/usr/bin/omp');
			// ...under the default identity (env overrides undefined)...
			expect(key).toBe(computeOmpCatalogKey('/usr/bin/omp', undefined));
			// ...with the binary's own dir first on PATH (co-located runtime),
			// not a raw process.env.
			const pathEntries = (env?.PATH ?? '').split(path.delimiter);
			expect(pathEntries[0]).toBe(path.dirname('/usr/bin/omp'));
			expect(pathEntries.length).toBeGreaterThan(1);
		});

		it('does not warm the omp catalog when omp is not installed', async () => {
			// Default mock: no binaries found. omp detection fails, so no prime fires.
			mockExecFileNoThrow.mockResolvedValue({ stdout: '', stderr: 'not found', exitCode: 1 });

			await detector.detectAgents();

			expect(primeOmpModelCatalog).not.toHaveBeenCalled();
		});

		it('should detect Hermes using the shared CLI metadata', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'hermes') {
					return { stdout: '/usr/local/bin/hermes\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			const agents = await detector.detectAgents();
			const hermesAgent = agents.find((a) => a.id === 'hermes');

			expect(hermesAgent?.available).toBe(true);
			expect(hermesAgent?.path).toBe('/usr/local/bin/hermes');
			expect(hermesAgent?.name).toBe('Hermes');
			expect(hermesAgent?.binaryName).toBe('hermes');
		});

		it('should keep Pi unavailable when its binary is missing', async () => {
			mockExecFileNoThrow.mockResolvedValue({ stdout: '', stderr: 'not found', exitCode: 1 });

			const agents = await detector.detectAgents();
			const piAgent = agents.find((a) => a.id === 'pi');

			expect(piAgent?.available).toBe(false);
			expect(piAgent?.path).toBeUndefined();
			expect(piAgent?.name).toBe('Pi');
			expect(piAgent?.binaryName).toBe('pi');
		});

		it('should detect Pi using the shared CLI metadata', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (args[0] === 'pi') {
					return { stdout: '/usr/local/bin/pi\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			const agents = await detector.detectAgents();
			const piAgent = agents.find((a) => a.id === 'pi');

			expect(piAgent?.available).toBe(true);
			expect(piAgent?.path).toBe('/usr/local/bin/pi');
			expect(piAgent?.name).toBe('Pi');
			expect(piAgent?.binaryName).toBe('pi');
		});

		it('should use deduplication for parallel calls', async () => {
			let callCount = 0;
			mockExecFileNoThrow.mockImplementation(async () => {
				callCount++;
				// Simulate slow detection
				await new Promise((resolve) => setTimeout(resolve, 50));
				return { stdout: '/usr/bin/found\n', stderr: '', exitCode: 0 };
			});

			// Start multiple detections simultaneously
			const promises = [detector.detectAgents(), detector.detectAgents(), detector.detectAgents()];

			const results = await Promise.all(promises);

			// All should return the same result (same reference)
			expect(results[0]).toBe(results[1]);
			expect(results[1]).toBe(results[2]);
		});

		it('should include agent metadata', async () => {
			mockExecFileNoThrow.mockResolvedValue({
				stdout: '/usr/bin/claude\n',
				stderr: '',
				exitCode: 0,
			});

			const agents = await detector.detectAgents();
			const claudeAgent = agents.find((a) => a.id === 'claude-code');

			expect(claudeAgent?.name).toBe('Claude Code');
			expect(claudeAgent?.binaryName).toBe('claude');
			expect(claudeAgent?.command).toBe('claude');
			expect(claudeAgent?.args).toContain('--print');
			expect(claudeAgent?.args).toContain('--verbose');
			expect(claudeAgent?.fullAccessArgs).toContain('--dangerously-skip-permissions');
		});

		it('should include terminal as hidden agent', async () => {
			mockExecFileNoThrow.mockResolvedValue({ stdout: '/bin/bash\n', stderr: '', exitCode: 0 });

			const agents = await detector.detectAgents();
			const terminal = agents.find((a) => a.id === 'terminal');

			expect(terminal?.hidden).toBe(true);
			expect(terminal?.requiresPty).toBe(true);
		});

		it('should log agent detection progress', async () => {
			mockExecFileNoThrow.mockResolvedValue({
				stdout: '/usr/bin/claude\n',
				stderr: '',
				exitCode: 0,
			});

			await detector.detectAgents();

			expect(logger.info).toHaveBeenCalledWith(
				expect.stringContaining('Agent detection starting'),
				'AgentDetector'
			);
			const calls = logger.info.mock.calls;
			const completeCall = calls.find((call) => call[0].includes('Agent detection complete'));
			expect(completeCall).toBeDefined();
			expect(completeCall[1]).toBe('AgentDetector');
		});

		it('should log when agents are found', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'claude') {
					return { stdout: '/usr/bin/claude\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			await detector.detectAgents();

			expect(logger.info).toHaveBeenCalledWith(
				expect.stringContaining('Claude Code'),
				'AgentDetector'
			);
		});

		it('should log warnings for missing agents (except bash)', async () => {
			mockExecFileNoThrow.mockResolvedValue({ stdout: '', stderr: '', exitCode: 1 });

			await detector.detectAgents();

			// Should warn about missing agents
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('Claude Code'),
				'AgentDetector'
			);

			// But not about bash (it's always present)
			const bashWarning = (logger.warn as any).mock.calls.find(
				(call: any[]) => call[0].includes('Terminal') && call[0].includes('bash')
			);
			expect(bashWarning).toBeUndefined();
		});
	});

	describe('custom path detection', () => {
		beforeEach(() => {
			vi.spyOn(fs.promises, 'stat').mockImplementation(async () => {
				throw new Error('ENOENT');
			});
			vi.spyOn(fs.promises, 'access').mockImplementation(async () => undefined);
		});

		it('should check custom path when set', async () => {
			const statMock = vi.spyOn(fs.promises, 'stat').mockResolvedValue({
				isFile: () => true,
			} as fs.Stats);

			detector.setCustomPaths({ 'claude-code': '/custom/claude' });
			await detector.detectAgents();

			expect(statMock).toHaveBeenCalledWith('/custom/claude');
		});

		it('should use custom path when valid', async () => {
			vi.spyOn(fs.promises, 'stat').mockResolvedValue({
				isFile: () => true,
			} as fs.Stats);

			detector.setCustomPaths({ 'claude-code': '/custom/claude' });
			const agents = await detector.detectAgents();

			const claude = agents.find((a) => a.id === 'claude-code');
			expect(claude?.available).toBe(true);
			expect(claude?.path).toBe('/custom/claude');
			expect(claude?.customPath).toBe('/custom/claude');
		});

		it('should reject non-file custom paths', async () => {
			vi.spyOn(fs.promises, 'stat').mockResolvedValue({
				isFile: () => false, // Directory
			} as fs.Stats);
			// Ensure access mock is still active for path probing fallback
			vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('ENOENT'));

			detector.setCustomPaths({ 'claude-code': '/custom/claude-dir' });
			const agents = await detector.detectAgents();

			const claude = agents.find((a) => a.id === 'claude-code');
			expect(claude?.available).toBe(false);
		});

		it('should reject non-executable custom paths on Unix', async () => {
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });

			try {
				vi.spyOn(fs.promises, 'stat').mockResolvedValue({
					isFile: () => true,
				} as fs.Stats);
				vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('EACCES'));

				// Create a fresh detector to pick up the platform change
				const unixDetector = new AgentDetector();
				unixDetector.setCustomPaths({ 'claude-code': '/custom/claude' });
				const agents = await unixDetector.detectAgents();

				const claude = agents.find((a) => a.id === 'claude-code');
				expect(claude?.available).toBe(false);

				expect(logger.warn).toHaveBeenCalledWith(
					expect.stringContaining('not executable'),
					'PathProber'
				);
			} finally {
				Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
			}
		});

		it('should skip X_OK permission check on Windows for custom paths', async () => {
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

			try {
				// Mock fs.promises.access to reject (so probeWindowsPaths returns null for unknown paths)
				const accessMock = vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('ENOENT'));
				vi.spyOn(fs.promises, 'stat').mockResolvedValue({
					isFile: () => true,
				} as fs.Stats);

				// Create a fresh detector to pick up the platform change
				const winDetector = new AgentDetector();
				winDetector.setCustomPaths({ 'claude-code': 'C:\\custom\\claude.exe' });
				const agents = await winDetector.detectAgents();

				const claude = agents.find((a) => a.id === 'claude-code');
				expect(claude?.available).toBe(true);
				// On Windows, access should not be called with X_OK flag for custom paths
				// Note: probeWindowsPaths may call access with F_OK for other agents,
				// but the key is that the executable check (X_OK) is skipped for custom paths
				const xokCalls = accessMock.mock.calls.filter((call) => call[1] === fs.constants.X_OK);
				expect(xokCalls).toHaveLength(0);
			} finally {
				Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
			}
		});

		it('should fall back to PATH when custom path is invalid', async () => {
			// Ensure we're in Unix mode for this test
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });

			vi.spyOn(fs.promises, 'stat').mockRejectedValue(new Error('ENOENT'));
			// Ensure access mock is active for path probing fallback to use 'which' instead of finding real binary
			vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('ENOENT'));
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (args[0] === 'claude') {
					return { stdout: '/usr/bin/claude\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			// Create a new detector to pick up the platform
			const unixDetector = new AgentDetector();
			unixDetector.setCustomPaths({ 'claude-code': '/invalid/path' });
			const agents = await unixDetector.detectAgents();

			const claude = agents.find((a) => a.id === 'claude-code');
			expect(claude?.available).toBe(true);
			expect(claude?.path).toBe('/usr/bin/claude');
			expect(claude?.customPath).toBeUndefined();

			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('custom path not valid'),
				'AgentDetector'
			);

			Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
		});

		it('should log when found at custom path', async () => {
			vi.spyOn(fs.promises, 'stat').mockResolvedValue({
				isFile: () => true,
			} as fs.Stats);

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
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (args[0] === 'claude') {
					return { stdout: '/usr/bin/claude\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			detector.setCustomPaths({ 'claude-code': '/invalid/path' });
			await detector.detectAgents();

			expect(logger.info).toHaveBeenCalledWith(
				expect.stringContaining('found in PATH'),
				'AgentDetector'
			);
		});
	});

	describe('binary detection', () => {
		it('should use which command on Unix', async () => {
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });

			try {
				// Create a new detector to pick up the platform change
				const unixDetector = new AgentDetector();
				mockExecFileNoThrow.mockResolvedValue({
					stdout: '/usr/bin/claude\n',
					stderr: '',
					exitCode: 0,
				});

				await unixDetector.detectAgents();

				expect(mockExecFileNoThrow).toHaveBeenCalledWith(
					'which',
					expect.any(Array),
					undefined,
					expect.any(Object)
				);
			} finally {
				Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
			}
		});

		it('should use where command on Windows', async () => {
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

			try {
				// Mock fs.promises.access to reject so probeWindowsPaths doesn't find anything
				// This forces fallback to 'where' command
				vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('ENOENT'));

				const winDetector = new AgentDetector();
				mockExecFileNoThrow.mockResolvedValue({
					stdout: 'C:\\claude.exe\n',
					stderr: '',
					exitCode: 0,
				});

				await winDetector.detectAgents();

				expect(mockExecFileNoThrow).toHaveBeenCalledWith(
					'where',
					expect.any(Array),
					undefined,
					expect.any(Object)
				);
			} finally {
				Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
			}
		});

		it('should take first match when multiple paths returned', async () => {
			mockExecFileNoThrow.mockResolvedValue({
				stdout: '/usr/local/bin/claude\n/usr/bin/claude\n/home/user/bin/claude\n',
				stderr: '',
				exitCode: 0,
			});

			const agents = await detector.detectAgents();
			const claude = agents.find((a) => a.id === 'claude-code');

			expect(claude?.path).toBe('/usr/local/bin/claude');
		});

		it('should handle exceptions in binary detection', async () => {
			mockExecFileNoThrow.mockRejectedValue(new Error('spawn failed'));

			const agents = await detector.detectAgents();

			// All agents should be marked as unavailable
			expect(agents.every((a) => !a.available)).toBe(true);
		});
	});

	describe('expanded environment', () => {
		it('should expand PATH with common directories', async () => {
			// Can't mock os.homedir in ESM, but we can verify the static paths are added
			await detector.detectAgents();

			// Check that execFileNoThrow was called with expanded env
			const expectedPath =
				process.platform === 'win32'
					? path.join(os.homedir(), '.local', 'bin')
					: '/opt/homebrew/bin';

			expect(mockExecFileNoThrow).toHaveBeenCalledWith(
				expect.any(String),
				expect.any(Array),
				undefined,
				expect.objectContaining({
					PATH: expect.stringContaining(expectedPath),
				})
			);

			const expectedPath2 =
				process.platform === 'win32' ? path.join(os.homedir(), 'scoop', 'shims') : '/usr/local/bin';

			expect(mockExecFileNoThrow).toHaveBeenCalledWith(
				expect.any(String),
				expect.any(Array),
				undefined,
				expect.objectContaining({
					PATH: expect.stringContaining(expectedPath2),
				})
			);
		});

		it('should include user-specific paths based on actual homedir', async () => {
			// Ensure we're in Unix mode for this test
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });

			// Since we can't mock os.homedir in ESM, verify paths include actual home directory
			const actualHome = os.homedir();

			// Create a new detector to pick up the platform
			const unixDetector = new AgentDetector();
			await unixDetector.detectAgents();

			expect(mockExecFileNoThrow).toHaveBeenCalledWith(
				expect.any(String),
				expect.any(Array),
				undefined,
				expect.objectContaining({
					PATH: expect.stringContaining(`${actualHome}/.local/bin`),
				})
			);

			expect(mockExecFileNoThrow).toHaveBeenCalledWith(
				expect.any(String),
				expect.any(Array),
				undefined,
				expect.objectContaining({
					PATH: expect.stringContaining(`${actualHome}/.claude/local`),
				})
			);

			Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
		});

		it('should preserve existing PATH', async () => {
			const originalPath = process.env.PATH;
			process.env.PATH = '/existing/path:/another/path';

			const newDetector = new AgentDetector();
			await newDetector.detectAgents();

			expect(mockExecFileNoThrow).toHaveBeenCalledWith(
				expect.any(String),
				expect.any(Array),
				undefined,
				expect.objectContaining({
					PATH: expect.stringContaining('/existing/path'),
				})
			);

			process.env.PATH = originalPath;
		});

		it('should not duplicate paths already in PATH', async () => {
			const originalPath = process.env.PATH;
			const testPath =
				process.platform === 'win32'
					? path.join(os.homedir(), '.local', 'bin')
					: '/opt/homebrew/bin';
			const delimiter = process.platform === 'win32' ? ';' : ':';
			process.env.PATH = `${testPath}${delimiter}/usr/bin`;

			const newDetector = new AgentDetector();
			await newDetector.detectAgents();

			const call = mockExecFileNoThrow.mock.calls[0];
			const env = call[3] as NodeJS.ProcessEnv;
			const pathParts = (env.PATH || '').split(delimiter);

			// Should only appear once
			const testPathCount = pathParts.filter((p) => p === testPath).length;
			expect(testPathCount).toBe(1);

			process.env.PATH = originalPath;
		});

		it('should handle empty PATH', async () => {
			// Ensure we're in Unix mode for this test
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });

			const originalPath = process.env.PATH;
			process.env.PATH = '';

			const newDetector = new AgentDetector();
			await newDetector.detectAgents();

			expect(mockExecFileNoThrow).toHaveBeenCalledWith(
				expect.any(String),
				expect.any(Array),
				undefined,
				expect.objectContaining({
					PATH: expect.stringContaining('/opt/homebrew/bin'),
				})
			);

			process.env.PATH = originalPath;
			Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
		});
	});

	describe('getAgent', () => {
		it('should return agent by ID', async () => {
			mockExecFileNoThrow.mockResolvedValue({
				stdout: '/usr/bin/claude\n',
				stderr: '',
				exitCode: 0,
			});

			const agent = await detector.getAgent('claude-code');

			expect(agent).not.toBeNull();
			expect(agent?.id).toBe('claude-code');
			expect(agent?.name).toBe('Claude Code');
		});

		it('should return null for unknown ID', async () => {
			mockExecFileNoThrow.mockResolvedValue({ stdout: '', stderr: '', exitCode: 1 });

			const agent = await detector.getAgent('unknown-agent');

			expect(agent).toBeNull();
		});

		it('should trigger detection if not cached', async () => {
			mockExecFileNoThrow.mockResolvedValue({
				stdout: '/usr/bin/claude\n',
				stderr: '',
				exitCode: 0,
			});

			await detector.getAgent('claude-code');

			expect(mockExecFileNoThrow).toHaveBeenCalled();
		});

		it('should use cache for subsequent calls', async () => {
			mockExecFileNoThrow.mockResolvedValue({
				stdout: '/usr/bin/claude\n',
				stderr: '',
				exitCode: 0,
			});

			await detector.getAgent('claude-code');
			const singleCallCount = mockExecFileNoThrow.mock.calls.length;

			// Per-agent cache serves repeated lookups for the same agent without re-probing.
			await detector.getAgent('claude-code');
			expect(mockExecFileNoThrow.mock.calls.length).toBe(singleCallCount);

			// Full detection populates the cache for all agents.
			await detector.detectAgents();
			const fullCallCount = mockExecFileNoThrow.mock.calls.length;

			await detector.getAgent('terminal');
			expect(mockExecFileNoThrow.mock.calls.length).toBe(fullCallCount);
		});
	});

	describe('clearCache', () => {
		it('should clear cached agents', async () => {
			mockExecFileNoThrow.mockResolvedValue({
				stdout: '/usr/bin/claude\n',
				stderr: '',
				exitCode: 0,
			});

			await detector.detectAgents();
			const initialCallCount = mockExecFileNoThrow.mock.calls.length;

			detector.clearCache();
			await detector.detectAgents();

			expect(mockExecFileNoThrow.mock.calls.length).toBeGreaterThan(initialCallCount);
		});

		it('should allow re-detection with different results', async () => {
			// First detection: claude available
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (args[0] === 'claude') {
					return { stdout: '/usr/bin/claude\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			const agents1 = await detector.detectAgents();
			expect(agents1.find((a) => a.id === 'claude-code')?.available).toBe(true);

			detector.clearCache();

			// Second detection: claude unavailable
			mockExecFileNoThrow.mockResolvedValue({ stdout: '', stderr: '', exitCode: 1 });

			const agents2 = await detector.detectAgents();
			expect(agents2.find((a) => a.id === 'claude-code')?.available).toBe(false);
		});
	});

	describe('edge cases', () => {
		it('should handle whitespace-only stdout from which', async () => {
			mockExecFileNoThrow.mockResolvedValue({ stdout: '   \n\t\n', stderr: '', exitCode: 0 });

			const agents = await detector.detectAgents();

			// Empty stdout should mean not found
			expect(agents.every((a) => !a.available || a.id === 'terminal')).toBe(true);
		});

		it('should handle concurrent detectAgents and clearCache', async () => {
			mockExecFileNoThrow.mockImplementation(async () => {
				await new Promise((resolve) => setTimeout(resolve, 50));
				return { stdout: '/usr/bin/found\n', stderr: '', exitCode: 0 };
			});

			const detectPromise = detector.detectAgents();
			detector.clearCache(); // Clear during detection

			const result = await detectPromise;
			expect(result).toBeDefined();
			// Should stay aligned with the live agent catalog, even as new agents are added.
			expect(result.length).toBe(getAgentIds().length);
		});

		it('should handle very long PATH', async () => {
			const originalPath = process.env.PATH;
			// Create a very long PATH
			const longPath = Array(1000).fill('/some/path').join(':');
			process.env.PATH = longPath;

			const newDetector = new AgentDetector();
			await newDetector.detectAgents();

			// Should still work
			expect(mockExecFileNoThrow).toHaveBeenCalled();

			process.env.PATH = originalPath;
		});

		it('should include all system paths in expanded environment', async () => {
			// Ensure we're in Unix mode for this test
			const originalPlatform = process.platform;
			Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });

			// Create a new detector to pick up the platform
			const unixDetector = new AgentDetector();

			// Test that system paths are properly included
			await unixDetector.detectAgents();

			const call = mockExecFileNoThrow.mock.calls[0];
			const env = call[3] as NodeJS.ProcessEnv;
			const path = env.PATH || '';

			// Check critical system paths
			expect(path).toContain('/usr/bin');
			expect(path).toContain('/bin');
			expect(path).toContain('/usr/local/bin');
			expect(path).toContain('/opt/homebrew/bin');

			Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
		});

		it('should handle undefined PATH', async () => {
			const originalPath = process.env.PATH;
			delete process.env.PATH;

			const newDetector = new AgentDetector();
			await newDetector.detectAgents();

			expect(mockExecFileNoThrow).toHaveBeenCalled();

			process.env.PATH = originalPath;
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
		beforeEach(async () => {
			// Setup: opencode is available
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'opencode') {
					return { stdout: '/usr/bin/opencode\n', stderr: '', exitCode: 0 };
				}
				if (binaryName === 'bash') {
					return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				}
				// For model discovery command
				if (cmd === '/usr/bin/opencode' && args[0] === 'models') {
					return {
						stdout: 'opencode/gpt-5-nano\nopencode/grok-code\nollama/qwen3:8b\n',
						stderr: '',
						exitCode: 0,
					};
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			// Pre-detect agents so they're cached
			await detector.detectAgents();
		});

		/** Make claude-code resolve so discoverModels() reaches the discovery branch. */
		const mockClaudeAvailable = () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'claude') {
					return { stdout: '/usr/bin/claude\n', stderr: '', exitCode: 0 };
				}
				if (binaryName === 'bash') {
					return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});
		};

		/**
		 * Catalog shape A: one file holding every surface, keyed by name under
		 * `document.surfaces`, each surface carrying an ARRAY of selector configs.
		 * Observed on Claude Code 2.1.257 as `published-<hash>.json`.
		 */
		const catalogShapeA = (...ids: string[]) =>
			JSON.stringify({
				document: {
					surfaces: {
						// Other surfaces carry different model lists; only `cc` is Claude Code.
						chat: { model_selector_config: [{ models: [{ id: 'chat-only-model' }] }] },
						cc: { model_selector_config: [{ models: ids.map((id) => ({ id })) }] },
					},
				},
			});

		/**
		 * Catalog shape B: one file PER surface, the surface named in a field
		 * instead of a key, and a single selector config object instead of an
		 * array. Observed on Claude Code 2.1.294 as `<uuid>-<hash>-<surface>.json`.
		 */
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

		it('should discover models from the Claude Code model catalog (shape A)', async () => {
			mockClaudeAvailable();

			_readdirSync.mockReturnValue(['published-floor.json', 'published-abc123.json']);
			_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
				if (typeof filePath === 'string' && filePath.includes('published-abc123.json')) {
					return catalogShapeA('claude-opus-5-5', 'claude-sonnet-5-5');
				}
				throw new Error('ENOENT');
			});

			detector.clearCache();
			await detector.detectAgents();

			const models = await detector.discoverModels('claude-code');
			// Aliases stay at the head of the list, full IDs follow.
			expect(models.slice(0, 6)).toEqual([
				'fable',
				'sonnet',
				'opus',
				'haiku',
				'opus[1m]',
				'sonnet[1m]',
			]);
			expect(models).toContain('claude-opus-5-5');
			expect(models).toContain('claude-sonnet-5-5');
			// published-floor.json is an index, not a catalog.
			expect(_readFileSync).not.toHaveBeenCalledWith(
				expect.stringContaining('published-floor.json'),
				expect.anything()
			);
			// Another surface's models must not leak into the Claude Code list.
			expect(models).not.toContain('chat-only-model');
		});

		it('should discover models from the per-surface catalog layout (shape B)', async () => {
			mockClaudeAvailable();

			// Newer CLI builds write one file per surface and drop the `published-`
			// prefix entirely, so the reader must not key off the file name.
			_readdirSync.mockReturnValue([
				'published-floor.json',
				'0f2b-9a1c-cc.json',
				'0f2b-9a1c-chat.json',
				'not-a-catalog.txt',
			]);
			_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
				if (typeof filePath !== 'string') throw new Error('ENOENT');
				if (filePath.includes('0f2b-9a1c-cc.json')) {
					return catalogShapeB('cc', 'claude-opus-5-5', 'claude-haiku-5-5');
				}
				if (filePath.includes('0f2b-9a1c-chat.json')) {
					return catalogShapeB('chat', 'chat-only-model');
				}
				throw new Error('ENOENT');
			});

			detector.clearCache();
			await detector.detectAgents();

			const models = await detector.discoverModels('claude-code');
			expect(models).toContain('claude-opus-5-5');
			expect(models).toContain('claude-haiku-5-5');
			// The surface lives in a field now, so only the field can exclude `chat`.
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
			mockClaudeAvailable();

			// A machine that upgraded mid-cycle keeps the old file next to the new one.
			_readdirSync.mockReturnValue(['published-abc123.json', '0f2b-9a1c-cc.json']);
			_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
				if (typeof filePath !== 'string') throw new Error('ENOENT');
				if (filePath.includes('published-abc123.json')) return catalogShapeA('claude-opus-5');
				if (filePath.includes('0f2b-9a1c-cc.json')) return catalogShapeB('cc', 'claude-opus-5-5');
				throw new Error('ENOENT');
			});

			detector.clearCache();
			await detector.detectAgents();

			const models = await detector.discoverModels('claude-code');
			expect(models).toContain('claude-opus-5');
			expect(models).toContain('claude-opus-5-5');
		});

		it('should surface models the user has run that the catalog does not list', async () => {
			mockClaudeAvailable();

			// The catalog carries only published models; a limited-access model is
			// reachable solely because this user has already run it.
			_readdirSync.mockReturnValue(['published-abc123.json']);
			_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
				if (typeof filePath !== 'string') {
					throw new Error('ENOENT');
				}
				if (filePath.includes('published-abc123.json')) {
					return catalogShapeA('claude-opus-5-5');
				}
				if (filePath.endsWith('.claude.json')) {
					return JSON.stringify({
						projects: {
							'/home/dev/a': { lastModelUsage: { 'claude-preview-9': { inputTokens: 1 } } },
							// Already in the catalog - must not be duplicated.
							'/home/dev/b': { lastModelUsage: { 'claude-opus-5-5': { inputTokens: 2 } } },
						},
					});
				}
				throw new Error('ENOENT');
			});

			detector.clearCache();
			await detector.detectAgents();

			const models = await detector.discoverModels('claude-code');
			expect(models).toContain('claude-preview-9');
			expect(models.filter((m) => m === 'claude-opus-5-5')).toHaveLength(1);
		});

		it('should surface used models when there is no catalog at all', async () => {
			mockClaudeAvailable();

			// Each source must stand on its own: no catalog directory, valid usage.
			_readdirSync.mockImplementation(() => {
				throw new Error('ENOENT');
			});
			_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
				if (typeof filePath === 'string' && filePath.endsWith('.claude.json')) {
					return JSON.stringify({
						projects: { '/home/dev/a': { lastModelUsage: { 'claude-preview-9': {} } } },
					});
				}
				throw new Error('ENOENT');
			});

			detector.clearCache();
			await detector.detectAgents();

			expect(await detector.discoverModels('claude-code')).toContain('claude-preview-9');
		});

		it('should keep catalog models when .claude.json is corrupt', async () => {
			mockClaudeAvailable();

			// The mirror of the case above: a good catalog must survive a bad
			// usage file, so neither source can quietly come to depend on the other.
			_readdirSync.mockReturnValue(['published-abc123.json']);
			_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
				if (typeof filePath !== 'string') throw new Error('ENOENT');
				if (filePath.includes('published-abc123.json')) return catalogShapeA('claude-opus-5-5');
				if (filePath.endsWith('.claude.json')) return '{ not json';
				throw new Error('ENOENT');
			});

			detector.clearCache();
			await detector.detectAgents();

			expect(await detector.discoverModels('claude-code')).toContain('claude-opus-5-5');
		});

		it('should still read the legacy stats cache when a machine has one', async () => {
			mockClaudeAvailable();

			// Current CLI builds no longer write this file here, but a machine that
			// ran an older build keeps its history in it.
			_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
				if (typeof filePath === 'string' && filePath.endsWith('stats-cache.json')) {
					return JSON.stringify({ modelUsage: { 'claude-opus-4-1-20250805': { cost: 1 } } });
				}
				throw new Error('ENOENT');
			});

			detector.clearCache();
			await detector.detectAgents();

			expect(await detector.discoverModels('claude-code')).toContain('claude-opus-4-1-20250805');
		});

		it('should read every source from CLAUDE_CONFIG_DIR when it is set', async () => {
			mockClaudeAvailable();

			// path.resolve, not path.join: the detector resolves CLAUDE_CONFIG_DIR, which
			// prefixes a drive letter on Windows, so a bare rooted path never matches.
			const configDir = path.resolve(path.sep, 'tmp', 'maestro-test-claude-account-b');
			const previous = process.env.CLAUDE_CONFIG_DIR;
			process.env.CLAUDE_CONFIG_DIR = configDir;

			try {
				_readdirSync.mockImplementation((dir: fs.PathLike) => {
					if (String(dir) === path.join(configDir, 'cache', 'model-catalog')) {
						return ['published-abc123.json'] as unknown as fs.Dirent[];
					}
					throw new Error('ENOENT');
				});
				_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
					if (typeof filePath !== 'string') throw new Error('ENOENT');
					if (
						filePath === path.join(configDir, 'cache', 'model-catalog', 'published-abc123.json')
					) {
						return catalogShapeA('claude-account-b-model');
					}
					if (filePath === path.join(configDir, '.claude.json')) {
						return JSON.stringify({
							projects: { '/w': { lastModelUsage: { 'claude-account-b-preview': {} } } },
						});
					}
					if (filePath === path.join(configDir, 'stats-cache.json')) {
						return JSON.stringify({ modelUsage: { 'claude-account-b-legacy': {} } });
					}
					// Anything under the default account is the bug this guards against.
					throw new Error('ENOENT');
				});

				detector.clearCache();
				await detector.detectAgents();

				const models = await detector.discoverModels('claude-code');
				expect(models).toContain('claude-account-b-model');
				expect(models).toContain('claude-account-b-preview');
				expect(models).toContain('claude-account-b-legacy');
				// The default account's `~/.claude.json` must not be consulted: with
				// CLAUDE_CONFIG_DIR set, the CLI writes inside the config dir instead.
				expect(_readFileSync).not.toHaveBeenCalledWith(
					path.join(os.homedir(), '.claude.json'),
					expect.anything()
				);
			} finally {
				if (previous === undefined) {
					delete process.env.CLAUDE_CONFIG_DIR;
				} else {
					process.env.CLAUDE_CONFIG_DIR = previous;
				}
			}
		});

		it('should treat a blank CLAUDE_CONFIG_DIR as unset', async () => {
			mockClaudeAvailable();

			// A blank value resolves to the process cwd if passed through verbatim,
			// which would point discovery at a directory that is nobody's account.
			const previous = process.env.CLAUDE_CONFIG_DIR;
			process.env.CLAUDE_CONFIG_DIR = '  ';

			try {
				_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
					if (filePath === path.join(os.homedir(), '.claude.json')) {
						return JSON.stringify({
							projects: { '/w': { lastModelUsage: { 'claude-default-account': {} } } },
						});
					}
					throw new Error('ENOENT');
				});

				detector.clearCache();
				await detector.detectAgents();

				expect(await detector.discoverModels('claude-code')).toContain('claude-default-account');
			} finally {
				if (previous === undefined) {
					delete process.env.CLAUDE_CONFIG_DIR;
				} else {
					process.env.CLAUDE_CONFIG_DIR = previous;
				}
			}
		});

		it('should skip a corrupt catalog file without losing the others', async () => {
			mockClaudeAvailable();

			_readdirSync.mockReturnValue(['published-broken.json', 'published-good.json']);
			_readFileSync.mockImplementation((filePath: fs.PathOrFileDescriptor) => {
				if (typeof filePath === 'string' && filePath.includes('published-broken.json')) {
					return '{ not json';
				}
				if (typeof filePath === 'string' && filePath.includes('published-good.json')) {
					return catalogShapeA('claude-opus-5-5');
				}
				throw new Error('ENOENT');
			});

			detector.clearCache();
			await detector.detectAgents();

			const models = await detector.discoverModels('claude-code');
			expect(models).toContain('claude-opus-5-5');
		});

		it('should return aliases when no Claude Code state is on disk', async () => {
			mockClaudeAvailable();

			_readFileSync.mockImplementation(() => {
				throw new Error('ENOENT');
			});

			detector.clearCache();
			await detector.detectAgents();

			const models = await detector.discoverModels('claude-code');
			expect(models).toEqual(['fable', 'sonnet', 'opus', 'haiku', 'opus[1m]', 'sonnet[1m]']);
		});

		it('should discover models for Codex from models_cache.json', async () => {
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
					{ slug: 'gpt-5.4', visibility: 'list' },
					{ slug: 'gpt-5.3-codex', visibility: 'list' },
					{ slug: 'gpt-5.1-codex', visibility: 'hide' },
					{ slug: 'o4-mini', visibility: 'list' },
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

			const models = await detector.discoverModels('codex');
			// Should include visible models, exclude hidden ones
			expect(models).toContain('gpt-5.4');
			expect(models).toContain('gpt-5.3-codex');
			expect(models).toContain('o4-mini');
			expect(models).not.toContain('gpt-5.1-codex'); // hidden
			expect(logger.info).toHaveBeenCalledWith(
				expect.stringContaining('Discovered 3 models'),
				'AgentDetector',
				expect.any(Object)
			);
		});

		it('should return empty array when Codex models_cache.json is missing', async () => {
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

			_readFileSync.mockImplementation(() => {
				throw new Error('ENOENT');
			});

			detector.clearCache();
			await detector.detectAgents();

			const models = await detector.discoverModels('codex');
			expect(models).toEqual([]);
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
			const models = await detector.discoverModels('openai-codex');
			expect(models).toEqual([]);
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('not available'),
				'AgentDetector'
			);
		});

		it('should return empty array for unknown agents', async () => {
			const models = await detector.discoverModels('unknown-agent');
			expect(models).toEqual([]);
		});

		it('should discover models for OpenCode', async () => {
			const models = await detector.discoverModels('opencode');
			expect(models).toEqual(['opencode/gpt-5-nano', 'opencode/grok-code', 'ollama/qwen3:8b']);
			expect(logger.info).toHaveBeenCalledWith(
				expect.stringContaining('Discovered 3 models'),
				'AgentDetector',
				expect.any(Object)
			);
		});

		it('should cache model discovery results', async () => {
			// First call
			const models1 = await detector.discoverModels('opencode');

			// Clear mocks to track new calls
			mockExecFileNoThrow.mockClear();

			// Second call should use cache
			const models2 = await detector.discoverModels('opencode');

			expect(models1).toEqual(models2);
			// No new model discovery calls should have been made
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
			// First call to populate cache
			await detector.discoverModels('opencode');

			// Clear mocks
			mockExecFileNoThrow.mockClear();

			// Force refresh
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (cmd === '/usr/bin/opencode' && args[0] === 'models') {
					return {
						stdout: 'new-model/fresh\n',
						stderr: '',
						exitCode: 0,
					};
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			const models = await detector.discoverModels('opencode', true);

			expect(models).toEqual(['new-model/fresh']);
			expect(mockExecFileNoThrow).toHaveBeenCalledWith(
				'/usr/bin/opencode',
				['models'],
				undefined,
				expect.any(Object)
			);
		});

		it('should handle model discovery command failure', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (cmd === '/usr/bin/opencode' && args[0] === 'models') {
					return { stdout: '', stderr: 'command failed', exitCode: 1 };
				}
				if (args[0] === 'opencode') {
					return { stdout: '/usr/bin/opencode\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			detector.clearCache();
			detector.clearModelCache();
			await detector.detectAgents();

			const models = await detector.discoverModels('opencode');

			expect(models).toEqual([]);
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('CLI model discovery failed'),
				'AgentDetector',
				expect.any(Object)
			);
		});

		it('should handle empty model list', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (cmd === '/usr/bin/opencode' && args[0] === 'models') {
					return { stdout: '', stderr: '', exitCode: 0 };
				}
				if (args[0] === 'opencode') {
					return { stdout: '/usr/bin/opencode\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			detector.clearCache();
			detector.clearModelCache();
			await detector.detectAgents();

			const models = await detector.discoverModels('opencode');

			expect(models).toEqual([]);
		});

		it('should filter out empty lines from model output', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (cmd === '/usr/bin/opencode' && args[0] === 'models') {
					return {
						stdout: '\n  \nmodel1\n\nmodel2\n  \n',
						stderr: '',
						exitCode: 0,
					};
				}
				if (args[0] === 'opencode') {
					return { stdout: '/usr/bin/opencode\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			detector.clearCache();
			detector.clearModelCache();
			await detector.detectAgents();

			const models = await detector.discoverModels('opencode');

			expect(models).toEqual(['model1', 'model2']);
		});

		it('should discover models for Oh My Pi from omp models --json', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (cmd === '/usr/bin/omp' && args[0] === 'models' && args[1] === '--json') {
					return {
						stdout: JSON.stringify({
							models: [
								{ id: 'claude-opus-4-8', selector: 'anthropic/claude-opus-4-8' },
								{ id: 'gpt-5.2', selector: 'openai-codex/gpt-5.2' },
								{ id: 'gpt-5.2', selector: 'openai-codex/gpt-5.2' },
							],
						}),
						stderr: '',
						exitCode: 0,
					};
				}
				if (args[0] === 'omp') {
					return { stdout: '/usr/bin/omp\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			detector.clearCache();
			detector.clearModelCache();
			await detector.detectAgents();

			const models = await detector.discoverModels('omp');

			// Prefers the provider-qualified selector and de-duplicates entries
			expect(models).toEqual(['anthropic/claude-opus-4-8', 'openai-codex/gpt-5.2']);
		});

		it('runs omp model discovery with the prime env, not the shared expanded env', async () => {
			// The `omp models --json` that feeds setOmpModelCatalog must run with the
			// same env as the two prime sites (detection warm-up and spawn), i.e.
			// buildOmpPrimeEnv: the binary's own dir first (co-located bun runtime)
			// plus ~/.bun/bin. getExpandedEnv() omits ~/.bun/bin, so discovery could
			// fail where the primes succeed and the catalogs would drift apart.
			Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
			// Pin the inherited PATH so a dev machine that already has ~/.bun/bin
			// exported cannot make the assertion below pass spuriously.
			const originalPath = process.env.PATH;
			process.env.PATH = '/inherited/only';

			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (cmd === '/usr/bin/omp' && args[0] === 'models' && args[1] === '--json') {
					return {
						stdout: JSON.stringify({ models: [{ selector: 'anthropic/claude-opus-4-8' }] }),
						stderr: '',
						exitCode: 0,
					};
				}
				if (args[0] === 'omp') {
					return { stdout: '/usr/bin/omp\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			let discoveryEnv: NodeJS.ProcessEnv | undefined;
			try {
				detector.clearCache();
				detector.clearModelCache();
				await detector.detectAgents();
				await detector.discoverModels('omp');

				const discoveryCall = mockExecFileNoThrow.mock.calls.find(
					(call) => call[0] === '/usr/bin/omp' && call[1][0] === 'models' && call[1][1] === '--json'
				);
				expect(discoveryCall).toBeDefined();
				discoveryEnv = discoveryCall![3] as NodeJS.ProcessEnv | undefined;
			} finally {
				process.env.PATH = originalPath;
			}

			const pathEntries = (discoveryEnv?.PATH ?? '').split(path.delimiter);
			// Binary's own dir first, so a co-located runtime resolves...
			expect(pathEntries[0]).toBe(path.dirname('/usr/bin/omp'));
			// ...and the bun install dir is on PATH (getExpandedEnv would not have it).
			expect(pathEntries).toContain(`${os.homedir()}/.bun/bin`);
		});

		it('does not cache a transient empty omp discovery failure', async () => {
			let attempt = 0;
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (cmd === '/usr/bin/omp' && args[0] === 'models' && args[1] === '--json') {
					attempt += 1;
					if (attempt === 1) {
						return { stdout: '', stderr: 'transient failure', exitCode: 1 };
					}
					return {
						stdout: JSON.stringify({ models: [{ selector: 'anthropic/claude-opus-4-8' }] }),
						stderr: '',
						exitCode: 0,
					};
				}
				if (args[0] === 'omp') {
					return { stdout: '/usr/bin/omp\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			detector.clearCache();
			detector.clearModelCache();
			await detector.detectAgents();

			const first = await detector.discoverModels('omp');
			expect(first).toEqual([]);

			// The empty failure must NOT be cached: a second call (no forceRefresh)
			// re-runs discovery and now succeeds.
			const second = await detector.discoverModels('omp');
			expect(second).toEqual(['anthropic/claude-opus-4-8']);
		});
	});

	describe('OpenCode batch mode configuration', () => {
		it('should use batchModePrefix with run subcommand for batch mode (YOLO mode)', async () => {
			// OpenCode uses 'run' subcommand for batch mode which auto-approves all permissions
			// The -p flag is for TUI mode only and doesn't work with --format json
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (args[0] === 'opencode') {
					return { stdout: '/usr/bin/opencode\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			const agents = await detector.detectAgents();
			const opencode = agents.find((a) => a.id === 'opencode');

			expect(opencode).toBeDefined();

			// OpenCode uses batchModePrefix: ['run'] for batch mode
			expect(opencode?.batchModePrefix).toEqual(['run']);

			// promptArgs should NOT be defined - prompt is passed as positional arg
			expect(opencode?.promptArgs).toBeUndefined();
		});

		it('should not have noPromptSeparator so -- separator prevents prompt misparse (#527)', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (args[0] === 'opencode') {
					return { stdout: '/usr/bin/opencode\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			const agents = await detector.detectAgents();
			const opencode = agents.find((a) => a.id === 'opencode');

			// noPromptSeparator removed: '--' separator prevents yargs from
			// misinterpreting leading '---' in prompts as flags
			expect(opencode?.noPromptSeparator).toBeUndefined();
		});

		it('should have correct jsonOutputArgs for JSON streaming', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (args[0] === 'opencode') {
					return { stdout: '/usr/bin/opencode\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			const agents = await detector.detectAgents();
			const opencode = agents.find((a) => a.id === 'opencode');

			expect(opencode?.jsonOutputArgs).toEqual(['--format', 'json', '--thinking']);
		});
	});

	describe('model cache TTL', () => {
		it('should invalidate model cache after TTL expires', async () => {
			vi.useFakeTimers();

			// Setup: opencode is available
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'opencode') {
					return { stdout: '/usr/bin/opencode\n', stderr: '', exitCode: 0 };
				}
				if (cmd === '/usr/bin/opencode' && args[0] === 'models') {
					return {
						stdout: 'initial-model\n',
						stderr: '',
						exitCode: 0,
					};
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			// Create detector with short TTL for testing (100ms)
			const shortTtlDetector = new AgentDetector(100);
			await shortTtlDetector.detectAgents();

			// First call - should fetch
			const models1 = await shortTtlDetector.discoverModels('opencode');
			expect(models1).toEqual(['initial-model']);

			// Clear mocks to track new calls
			mockExecFileNoThrow.mockClear();

			// Second call immediately - should use cache
			const models2 = await shortTtlDetector.discoverModels('opencode');
			expect(models2).toEqual(['initial-model']);
			expect(mockExecFileNoThrow).not.toHaveBeenCalledWith(
				'/usr/bin/opencode',
				['models'],
				undefined,
				expect.any(Object)
			);

			// Advance time past TTL
			vi.advanceTimersByTime(150);

			// Setup new response for after cache expires
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (cmd === '/usr/bin/opencode' && args[0] === 'models') {
					return {
						stdout: 'new-model-after-ttl\n',
						stderr: '',
						exitCode: 0,
					};
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			// Third call after TTL - should re-fetch
			const models3 = await shortTtlDetector.discoverModels('opencode');
			expect(models3).toEqual(['new-model-after-ttl']);
			expect(mockExecFileNoThrow).toHaveBeenCalledWith(
				'/usr/bin/opencode',
				['models'],
				undefined,
				expect.any(Object)
			);

			vi.useRealTimers();
		});

		it('should accept custom cache TTL in constructor', () => {
			const customTtlDetector = new AgentDetector(60000); // 1 minute
			expect(customTtlDetector).toBeDefined();
		});
	});

	describe('clearModelCache', () => {
		beforeEach(async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'opencode') {
					return { stdout: '/usr/bin/opencode\n', stderr: '', exitCode: 0 };
				}
				if (cmd === '/usr/bin/opencode' && args[0] === 'models') {
					return {
						stdout: 'model1\nmodel2\n',
						stderr: '',
						exitCode: 0,
					};
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			await detector.detectAgents();
		});

		it('should clear cache for a specific agent', async () => {
			// Populate cache
			await detector.discoverModels('opencode');

			// Clear cache for opencode
			detector.clearModelCache('opencode');

			// Clear mocks to track new calls
			mockExecFileNoThrow.mockClear();

			// Next call should re-fetch
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (cmd === '/usr/bin/opencode' && args[0] === 'models') {
					return { stdout: 'new-model\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			const models = await detector.discoverModels('opencode');

			expect(models).toEqual(['new-model']);
			expect(mockExecFileNoThrow).toHaveBeenCalledWith(
				'/usr/bin/opencode',
				['models'],
				undefined,
				expect.any(Object)
			);
		});

		it('should clear all model caches when called without agentId', async () => {
			// Populate cache
			await detector.discoverModels('opencode');

			// Clear all caches
			detector.clearModelCache();

			// Clear mocks
			mockExecFileNoThrow.mockClear();

			// Verify cache is empty (next call should re-fetch)
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				if (cmd === '/usr/bin/opencode' && args[0] === 'models') {
					return { stdout: 'refreshed-model\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 1 };
			});

			const models = await detector.discoverModels('opencode');

			expect(models).toEqual(['refreshed-model']);
			expect(mockExecFileNoThrow).toHaveBeenCalled();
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
		it('should discover effort levels for Claude Code from --help output', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'claude') {
					return { stdout: '/usr/bin/claude\n', stderr: '', exitCode: 0 };
				}
				if (binaryName === 'bash') {
					return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				}
				// Claude --help output
				if (cmd === '/usr/bin/claude' && args[0] === '--help') {
					return {
						stdout:
							'  --effort <level>                                  Effort level for the current session (low, medium, high, max)\n',
						stderr: '',
						exitCode: 0,
					};
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			detector.clearCache();
			await detector.detectAgents();

			const options = await detector.discoverConfigOptions('claude-code', 'effort');
			expect(options).toEqual(['', 'low', 'medium', 'high', 'max']);
		});

		it('should discover Claude effort levels from the validation probe when --help drops the parenthetical', async () => {
			// Newer Claude CLI builds print `--effort <level>  Effort level for the current session`
			// with no inline `(low, medium, ...)` list, so the --help regex no longer matches and
			// the effort dropdown renders empty. Fall back to probing the flag's validation error.
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'claude') {
					return { stdout: '/usr/bin/claude\n', stderr: '', exitCode: 0 };
				}
				if (binaryName === 'bash') {
					return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				}
				if (cmd === '/usr/bin/claude' && args[0] === '--help') {
					return {
						stdout:
							'  --effort <level>                                  Effort level for the current session\n',
						stderr: '',
						exitCode: 0,
					};
				}
				if (cmd === '/usr/bin/claude' && args[0] === '--effort') {
					return {
						stdout: '',
						stderr:
							"error: option '--effort <level>' argument '__maestro_probe__' is invalid. It must be one of: low, medium, high, xhigh, max\n",
						exitCode: 1,
					};
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			detector.clearCache();
			await detector.detectAgents();

			const options = await detector.discoverConfigOptions('claude-code', 'effort');
			expect(options).toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
		});

		it('should discover Claude effort levels from the probe warning (exit 0, no parenthetical in --help)', async () => {
			// Regression guard: a later Claude CLI build no longer rejects an invalid
			// --effort value. It prints a soft warning on stderr, exits 0, and still runs
			// --version. The warning names the valid set as `Valid values: ...` (not the
			// commander `It must be one of: ...`). Both --help and the old probe regex miss
			// this, so the effort dropdown/pill silently vanishes unless we parse it. See
			// the discoverConfigOptions probe fallback in detector.ts.
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'claude') {
					return { stdout: '/usr/bin/claude\n', stderr: '', exitCode: 0 };
				}
				if (binaryName === 'bash') {
					return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				}
				if (cmd === '/usr/bin/claude' && args[0] === '--help') {
					return {
						stdout:
							'  --effort <level>                                  Effort level for the current session\n',
						stderr: '',
						exitCode: 0,
					};
				}
				if (cmd === '/usr/bin/claude' && args[0] === '--effort') {
					return {
						stdout: 'claude-code/2.0.0\n',
						stderr:
							"Warning: Unknown --effort value '__maestro_probe__' - ignoring it and using the default effort. Valid values: low, medium, high, xhigh, max.\n",
						exitCode: 0,
					};
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			detector.clearCache();
			await detector.detectAgents();

			const options = await detector.discoverConfigOptions('claude-code', 'effort');
			expect(options).toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
		});

		it('falls back to static Claude effort levels when every discovery path fails', async () => {
			// Durability guard: the CLI scraping is inherently fragile (Anthropic has
			// reworded --help and the validation message more than once). If a future
			// build defeats both the --help regex AND the probe regex, discovery must
			// still return the static list from definitions.ts so the effort pill and
			// dropdown never silently vanish - not [].
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'claude') {
					return { stdout: '/usr/bin/claude\n', stderr: '', exitCode: 0 };
				}
				if (binaryName === 'bash') {
					return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				}
				if (cmd === '/usr/bin/claude' && args[0] === '--help') {
					// No parenthetical, and reworded so the --effort regex misses entirely.
					return {
						stdout: '  --effort <level>   Set the reasoning budget for this run\n',
						stderr: '',
						exitCode: 0,
					};
				}
				if (cmd === '/usr/bin/claude' && args[0] === '--effort') {
					// Probe output the regex can't parse (hypothetical future phrasing).
					return {
						stdout: 'claude-code/3.0.0\n',
						stderr: "Ignoring unrecognized --effort '__maestro_probe__'.\n",
						exitCode: 0,
					};
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			detector.clearCache();
			await detector.detectAgents();

			const options = await detector.discoverConfigOptions('claude-code', 'effort');
			expect(options).toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
		});

		it('should discover reasoning levels for Codex from models_cache.json', async () => {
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
				if (typeof filePath === 'string' && filePath.includes('models_cache.json')) {
					return cacheData;
				}
				throw new Error('ENOENT');
			});

			detector.clearCache();
			await detector.detectAgents();

			const options = await detector.discoverConfigOptions('codex', 'reasoningEffort');
			// Should include union of visible models' reasoning levels, sorted by severity
			expect(options).toEqual(['', 'minimal', 'low', 'medium', 'high', 'xhigh']);
			// Hidden model's levels should not be excluded (they share the same platform levels)
		});

		it('falls back to static Codex reasoning levels when models_cache.json is missing', async () => {
			mockExecFileNoThrow.mockImplementation(async (_cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'codex') {
					return { stdout: '/usr/bin/codex\n', stderr: '', exitCode: 0 };
				}
				if (binaryName === 'bash') {
					return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});
			_readFileSync.mockImplementation(() => {
				const error = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
				error.code = 'ENOENT';
				throw error;
			});

			detector.clearCache();
			await detector.detectAgents();

			const options = await detector.discoverConfigOptions('codex', 'reasoningEffort');
			// No `minimal`: every current Codex model refuses it with a 400, so the
			// fallback must not offer a setting that fails every turn.
			expect(options).toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
			expect(logger.debug).toHaveBeenCalledWith(
				'Could not read Codex models_cache.json for config option discovery',
				'AgentDetector'
			);
		});

		it('should fall back to static options for select config options without dynamic discovery', async () => {
			// Copilot-CLI's reasoningEffort is declared with a static `options` array
			// and no dynamic discovery branch. Without the static fallback the
			// effort dropdown in the UI would stay empty and hidden.
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'copilot') {
					return { stdout: '/usr/bin/copilot\n', stderr: '', exitCode: 0 };
				}
				if (binaryName === 'bash') {
					return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			detector.clearCache();
			await detector.detectAgents();

			const options = await detector.discoverConfigOptions('copilot-cli', 'reasoningEffort');
			expect(options).toEqual(['', 'low', 'medium', 'high', 'xhigh']);
		});

		it('should return empty array for unsupported option keys', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'claude') {
					return { stdout: '/usr/bin/claude\n', stderr: '', exitCode: 0 };
				}
				if (binaryName === 'bash') {
					return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			detector.clearCache();
			await detector.detectAgents();

			const options = await detector.discoverConfigOptions('claude-code', 'nonexistent');
			expect(options).toEqual([]);
		});

		it('should return empty for unavailable agents', async () => {
			const options = await detector.discoverConfigOptions('nonexistent-agent', 'effort');
			expect(options).toEqual([]);
		});

		it('should cache config option results', async () => {
			mockExecFileNoThrow.mockImplementation(async (cmd, args) => {
				const binaryName = args[0];
				if (binaryName === 'claude') {
					return { stdout: '/usr/bin/claude\n', stderr: '', exitCode: 0 };
				}
				if (binaryName === 'bash') {
					return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
				}
				if (cmd === '/usr/bin/claude' && args[0] === '--help') {
					return {
						stdout:
							'  --effort <level>                                  Effort level for the current session (low, medium, high, max)\n',
						stderr: '',
						exitCode: 0,
					};
				}
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			});

			detector.clearCache();
			await detector.detectAgents();

			const options1 = await detector.discoverConfigOptions('claude-code', 'effort');
			mockExecFileNoThrow.mockClear();

			const options2 = await detector.discoverConfigOptions('claude-code', 'effort');
			expect(options1).toEqual(options2);
			// Should not have called --help again (cached)
			expect(mockExecFileNoThrow).not.toHaveBeenCalledWith(
				'/usr/bin/claude',
				['--help'],
				undefined,
				expect.any(Object)
			);
		});
	});
});
