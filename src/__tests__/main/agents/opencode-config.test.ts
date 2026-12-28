/**
 * Tests for OpenCode config utilities
 *
 * Verifies config path resolution, model extraction from provider definitions,
 * and local config file discovery.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'path';
import {
	getOpenCodeConfigPaths,
	getOpenCodeCommandDirs,
	parseOpenCodeConfig,
	stripJsonc,
	withOpenCodeJsoncVariants,
	extractModelsFromConfig,
	discoverModelsFromLocalConfigs,
	readOpenCodeDenyRules,
	withOpenCodeUserDenyRules,
} from '../../../main/agents/opencode-config';
import {
	OPENCODE_AUTO_APPROVE_CONFIG_CONTENT,
	OPENCODE_READ_ONLY_CONFIG_CONTENT,
} from '../../../shared/opencodePermissions';
import { logger } from '../../../main/utils/logger';

// Mock fs
vi.mock('fs', () => ({
	promises: {
		readFile: vi.fn(),
	},
}));

// Mock logger
vi.mock('../../../main/utils/logger', () => ({
	logger: {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	},
}));

// Mock platformDetection
vi.mock('../../../shared/platformDetection', () => ({
	isWindows: vi.fn(() => false),
}));

import * as fs from 'fs';
import { isWindows } from '../../../shared/platformDetection';

describe('opencode-config', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe('parseOpenCodeConfig', () => {
		it('should parse valid JSON config', () => {
			const config = parseOpenCodeConfig('{"model": "ollama/qwen3:8b"}');
			expect(config).toEqual({ model: 'ollama/qwen3:8b' });
		});

		it('should return null for invalid JSON', () => {
			expect(parseOpenCodeConfig('not json')).toBeNull();
			expect(parseOpenCodeConfig('')).toBeNull();
		});

		it('should parse JSONC with comments and trailing commas (issue #2254)', () => {
			const jsonc = `{
				"$schema": "https://opencode.ai/config.json",
				// comments are valid in OpenCode config
				"provider": {
					"testprov": {
						"name": "TestProv", /* inline block */
						"models": {
							"testmodel": { "name": "Test Model" },
						},
					},
				},
			}`;
			const config = parseOpenCodeConfig(jsonc);
			expect(config).not.toBeNull();
			expect(extractModelsFromConfig(config!)).toEqual(['testprov/testmodel']);
			expect((config as Record<string, unknown>).$schema).toBe('https://opencode.ai/config.json');
		});

		it('should still return null for JSONC that is broken after stripping', () => {
			expect(parseOpenCodeConfig('{ // open\n "a": }')).toBeNull();
		});

		it('should end a line comment at a lone CR', () => {
			const config = parseOpenCodeConfig('{\r// note\r"model":"testprov/testmodel"\r}');
			expect(config?.model).toBe('testprov/testmodel');
		});

		it('should return null for an unterminated block comment', () => {
			expect(parseOpenCodeConfig('{"command":{"review":"incomplete"}} /* unfinished')).toBeNull();
		});
	});

	describe('stripJsonc', () => {
		it('should keep comment markers and commas that sit inside strings', () => {
			const input = '{"url": "http://x//y", "glob": "/*a*/", "list": "a, ]"}';
			expect(JSON.parse(stripJsonc(input))).toEqual({
				url: 'http://x//y',
				glob: '/*a*/',
				list: 'a, ]',
			});
		});

		it('should handle escaped quotes inside strings', () => {
			const input = '{"q": "say \\"hi\\" // not a comment", // real comment\n}';
			expect(JSON.parse(stripJsonc(input))).toEqual({ q: 'say "hi" // not a comment' });
		});

		it('should drop a trailing comma followed by a comment', () => {
			expect(JSON.parse(stripJsonc('[1, 2, /* last */ ]'))).toEqual([1, 2]);
		});
	});

	describe('withOpenCodeJsoncVariants', () => {
		it('should add a .jsonc variant before .json only for opencode.json paths', () => {
			expect(
				withOpenCodeJsoncVariants(['/a/opencode.json', '/home/.opencode.json', '/custom.json'])
			).toEqual(['/a/opencode.jsonc', '/a/opencode.json', '/home/.opencode.json', '/custom.json']);
		});
	});

	describe('extractModelsFromConfig', () => {
		it('should extract models from provider definitions', () => {
			const config = {
				provider: {
					ollama: {
						models: {
							'gpt-oss:latest': { name: 'GPT OSS' },
							'qwen3:8b': { name: 'Qwen3' },
						},
					},
					anthropic: {
						models: {
							'claude-sonnet-4-20250514': { name: 'Claude Sonnet' },
						},
					},
				},
			};
			const models = extractModelsFromConfig(config);
			expect(models).toEqual([
				'ollama/gpt-oss:latest',
				'ollama/qwen3:8b',
				'anthropic/claude-sonnet-4-20250514',
			]);
		});

		it('should include top-level model override', () => {
			const config = {
				model: 'anthropic/claude-sonnet-4-20250514',
				provider: {
					ollama: {
						models: {
							'qwen3:8b': { name: 'Qwen3' },
						},
					},
				},
			};
			const models = extractModelsFromConfig(config);
			expect(models).toEqual(['anthropic/claude-sonnet-4-20250514', 'ollama/qwen3:8b']);
		});

		it('should deduplicate top-level model when it matches a provider model', () => {
			const config = {
				model: 'ollama/qwen3:8b',
				provider: {
					ollama: {
						models: {
							'qwen3:8b': { name: 'Qwen3' },
						},
					},
				},
			};
			const models = extractModelsFromConfig(config);
			expect(models).toEqual(['ollama/qwen3:8b']);
		});

		it('should return empty array for config without providers or model', () => {
			expect(extractModelsFromConfig({})).toEqual([]);
			expect(extractModelsFromConfig({ provider: {} })).toEqual([]);
		});

		it('should skip providers without models property', () => {
			const config = {
				provider: {
					ollama: { npm: '@ai-sdk/openai-compatible' },
				},
			};
			expect(extractModelsFromConfig(config)).toEqual([]);
		});

		it('should ignore empty or whitespace model override', () => {
			expect(extractModelsFromConfig({ model: '' })).toEqual([]);
			expect(extractModelsFromConfig({ model: '   ' })).toEqual([]);
		});
	});

	describe('getOpenCodeConfigPaths', () => {
		it('should return POSIX paths in correct order', () => {
			vi.mocked(isWindows).mockReturnValue(false);
			const paths = getOpenCodeConfigPaths('/project', {});
			// The product assembles these with `path.join`, so route the expected
			// values through the same primitive to stay platform-symmetric (`\`
			// separators on Windows, `/` on POSIX).
			expect(paths).toEqual([
				path.join('/project', '.opencode', 'opencode.jsonc'),
				path.join('/project', '.opencode', 'opencode.json'),
				path.join('/project', 'opencode.jsonc'),
				path.join('/project', 'opencode.json'),
				expect.stringContaining(path.join('.opencode', 'opencode.jsonc')),
				expect.stringContaining(path.join('.opencode', 'opencode.json')),
				expect.stringContaining('.opencode.json'),
				expect.stringContaining(path.join('.config', 'opencode', 'opencode.jsonc')),
				expect.stringContaining(path.join('.config', 'opencode', 'opencode.json')),
			]);
		});

		it('should prepend OPENCODE_CONFIG env var when set', () => {
			vi.mocked(isWindows).mockReturnValue(false);
			const paths = getOpenCodeConfigPaths('/project', {
				OPENCODE_CONFIG: '/custom/opencode.json',
			});
			expect(paths[0]).toBe('/custom/opencode.json');
			expect(paths.length).toBe(10);
		});

		it('should return paths without project-local when cwd is undefined', () => {
			vi.mocked(isWindows).mockReturnValue(false);
			const paths = getOpenCodeConfigPaths(undefined, {});
			expect(paths.every((p) => !p.includes('undefined'))).toBe(true);
			expect(paths.length).toBe(5);
		});
		it('treats a blank XDG_CONFIG_HOME as unset', () => {
			const paths = getOpenCodeConfigPaths('/work/project', { XDG_CONFIG_HOME: '   ' });
			expect(paths.some((path) => path.includes('   '))).toBe(false);
		});
	});

	describe('getOpenCodeCommandDirs', () => {
		it('should return POSIX dirs in correct order', () => {
			vi.mocked(isWindows).mockReturnValue(false);
			const dirs = getOpenCodeCommandDirs('/project');
			expect(dirs).toEqual([
				path.join('/project', '.opencode', 'commands'),
				expect.stringContaining(path.join('.opencode', 'commands')),
				expect.stringContaining(path.join('.config', 'opencode', 'commands')),
			]);
		});

		it('should exclude project dir when cwd is undefined', () => {
			vi.mocked(isWindows).mockReturnValue(false);
			const dirs = getOpenCodeCommandDirs(undefined);
			expect(dirs.length).toBe(2);
		});
	});

	describe('discoverModelsFromLocalConfigs', () => {
		it('should merge models from multiple config files', async () => {
			// Simulate two config files found
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath: any) => {
				// Normalize separators: the product builds these paths with
				// `path.join`, which emits `\` on Windows. On POSIX this is a no-op.
				const p = String(filePath).replace(/\\/g, '/');
				if (p.includes('.opencode/opencode.json')) {
					return JSON.stringify({
						provider: {
							ollama: {
								models: {
									'qwen3:8b': { name: 'Qwen3' },
								},
							},
						},
					});
				}
				if (p.includes('.config/opencode/opencode.json')) {
					return JSON.stringify({
						provider: {
							anthropic: {
								models: {
									'claude-sonnet-4-20250514': { name: 'Claude Sonnet' },
								},
							},
						},
					});
				}
				const err: any = new Error('ENOENT');
				err.code = 'ENOENT';
				throw err;
			});

			const models = await discoverModelsFromLocalConfigs('/project');
			expect(models).toContain('ollama/qwen3:8b');
			expect(models).toContain('anthropic/claude-sonnet-4-20250514');
		});

		it('should deduplicate models across config files', async () => {
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath: any) => {
				const p = String(filePath).replace(/\\/g, '/');
				if (p.includes('.opencode/opencode.json') || p.includes('.config/opencode/opencode.json')) {
					return JSON.stringify({
						provider: {
							ollama: {
								models: { 'qwen3:8b': { name: 'Qwen3' } },
							},
						},
					});
				}
				const err: any = new Error('ENOENT');
				err.code = 'ENOENT';
				throw err;
			});

			const models = await discoverModelsFromLocalConfigs('/project');
			const count = models.filter((m) => m === 'ollama/qwen3:8b').length;
			expect(count).toBe(1);
		});

		it('should discover models from .opencode/opencode.jsonc in the project (issue #2254)', async () => {
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath: any) => {
				const p = String(filePath).replace(/\\/g, '/');
				if (p === '/project/.opencode/opencode.jsonc') {
					return `{
						// project-scoped provider
						"provider": { "testprov": { "models": { "testmodel": {}, }, }, },
					}`;
				}
				const err: any = new Error('ENOENT');
				err.code = 'ENOENT';
				throw err;
			});

			const models = await discoverModelsFromLocalConfigs('/project');
			expect(models).toEqual(['testprov/testmodel']);
		});

		it('should return empty array when no config files exist', async () => {
			vi.mocked(fs.promises.readFile).mockImplementation(async () => {
				const err: any = new Error('ENOENT');
				err.code = 'ENOENT';
				throw err;
			});

			const models = await discoverModelsFromLocalConfigs();
			expect(models).toEqual([]);
		});

		it('should skip invalid JSON config files', async () => {
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath: any) => {
				const p = String(filePath);
				if (p.includes('.opencode/opencode.json')) {
					return 'not valid json';
				}
				const err: any = new Error('ENOENT');
				err.code = 'ENOENT';
				throw err;
			});

			const models = await discoverModelsFromLocalConfigs();
			expect(models).toEqual([]);
		});
	});
	describe('user deny rules (#2265)', () => {
		/** Serve the given files by path suffix; everything else is ENOENT. */
		function serveConfigs(files: Record<string, unknown>) {
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath: any) => {
				const p = String(filePath).replace(/\\/g, '/');
				for (const [suffix, body] of Object.entries(files)) {
					if (p.endsWith(suffix)) return typeof body === 'string' ? body : JSON.stringify(body);
				}
				const err: any = new Error('ENOENT');
				err.code = 'ENOENT';
				throw err;
			});
		}

		it('reads deny rules from the global and the project config', async () => {
			serveConfigs({
				'.config/opencode/opencode.json': {
					permission: { external_directory: { '~/Desktop/**': 'deny', '/tmp/**': 'allow' } },
				},
				'project/opencode.json': { permission: { bash: { 'rm *': 'deny' } } },
			});

			const rules = await readOpenCodeDenyRules('/work/project');

			expect(rules).toEqual(
				expect.arrayContaining([
					{ tool: 'external_directory', pattern: '~/Desktop/**' },
					{ tool: 'bash', pattern: 'rm *' },
				])
			);
			expect(rules).toHaveLength(2);
		});

		it('reads deny rules from every ancestor directory of the project', async () => {
			serveConfigs({
				'work/opencode.json': { permission: { bash: { 'npm publish*': 'deny' } } },
			});
			const rules = await readOpenCodeDenyRules('/work/project');
			expect(rules).toEqual([{ tool: 'bash', pattern: 'npm publish*' }]);
		});
		it('reads deny rules from an opencode.jsonc in an ancestor directory', async () => {
			serveConfigs({
				'work/opencode.jsonc':
					'{\n\t// parent policy\n\t"permission": { "bash": { "npm publish*": "deny" } }\n}',
			});
			const rules = await readOpenCodeDenyRules('/work/project');
			expect(rules).toEqual([{ tool: 'bash', pattern: 'npm publish*' }]);
		});
		it('resolves a relative OPENCODE_CONFIG against the spawn cwd', async () => {
			serveConfigs({
				'project/policy/deny.json': { permission: { bash: { 'rm *': 'deny' } } },
			});
			const rules = await readOpenCodeDenyRules('/work/project', {
				OPENCODE_CONFIG: 'policy/deny.json',
			});
			expect(rules).toEqual([{ tool: 'bash', pattern: 'rm *' }]);
		});
		it('appends the deny rules after the blanket allow so they match last', async () => {
			serveConfigs({
				'.config/opencode/opencode.json': {
					permission: { external_directory: { '~/Desktop/**': 'deny' } },
				},
			});

			const env = await withOpenCodeUserDenyRules({
				OPENCODE_CONFIG_CONTENT: OPENCODE_AUTO_APPROVE_CONFIG_CONTENT,
				OTHER: 'kept',
			});

			expect(env.OTHER).toBe('kept');
			const permission = JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permission;
			expect(permission['*']).toBe('allow');
			expect(Object.entries(permission.external_directory)).toEqual([
				['*', 'allow'],
				['~/Desktop/**', 'deny'],
			]);
		});

		it('adds the deny rules to the read-only config without dropping its agent rules', async () => {
			serveConfigs({
				'.config/opencode/opencode.json': {
					permission: { read: { '*.env': 'deny' } },
				},
			});

			const env = await withOpenCodeUserDenyRules({
				OPENCODE_CONFIG_CONTENT: OPENCODE_READ_ONLY_CONFIG_CONTENT,
			});

			const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
			expect(config.permission.read).toEqual({ '*.env': 'deny' });
			expect(config.agent).toEqual(JSON.parse(OPENCODE_READ_ONLY_CONFIG_CONTENT).agent);
		});

		it('leaves a user-supplied inline config alone and reads no files', async () => {
			const own = '{"permission":{"*":"ask"}}';
			const input = { OPENCODE_CONFIG_CONTENT: own };

			const env = await withOpenCodeUserDenyRules(input, '/work/project');

			expect(env).toBe(input);
			expect(fs.promises.readFile).not.toHaveBeenCalled();
		});

		it('returns the env unchanged when no config holds a deny rule', async () => {
			serveConfigs({ '.config/opencode/opencode.json': { permission: { bash: 'ask' } } });
			const input = { OPENCODE_CONFIG_CONTENT: OPENCODE_AUTO_APPROVE_CONFIG_CONTENT };

			expect(await withOpenCodeUserDenyRules(input)).toBe(input);
		});

		it('warns and skips a config file that is not valid JSON', async () => {
			serveConfigs({ '.config/opencode/opencode.json': '{ not json' });

			expect(await readOpenCodeDenyRules()).toEqual([]);
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('deny rules are not applied'),
				expect.any(String)
			);
		});

		it('reads the config named by OPENCODE_CONFIG in the agent env', async () => {
			serveConfigs({ 'custom/opencode.json': { permission: { edit: 'deny' } } });

			const env = await withOpenCodeUserDenyRules({
				OPENCODE_CONFIG_CONTENT: OPENCODE_AUTO_APPROVE_CONFIG_CONTENT,
				OPENCODE_CONFIG: '/home/me/custom/opencode.json',
			});

			expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permission.edit).toEqual({ '*': 'deny' });
		});

		it('reads OPENCODE_CONFIG from the global shell env, with ~ expanded', async () => {
			serveConfigs({ 'custom/opencode.json': { permission: { edit: 'deny' } } });

			const env = await withOpenCodeUserDenyRules(
				{ OPENCODE_CONFIG_CONTENT: OPENCODE_AUTO_APPROVE_CONFIG_CONTENT },
				'/work/project',
				{ OPENCODE_CONFIG: '~/custom/opencode.json' }
			);

			expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permission.edit).toEqual({ '*': 'deny' });
		});
	});
});
