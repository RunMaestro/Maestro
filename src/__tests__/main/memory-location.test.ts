/**
 * Tests for memory-location.ts - which store a Memory Viewer request resolves to.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let sessions: Array<Record<string, unknown>> = [];
let agentConfigs: Record<string, Record<string, unknown>> = {};
let shellEnvVars: Record<string, string> = {};

vi.mock('../../main/stores/instances', () => ({ isInitialized: () => true }));
vi.mock('../../main/stores/getters', () => ({
	getSessionsStore: () => ({ get: () => sessions }),
	getSettingsStore: () => ({
		get: (key: string, fallback?: unknown) => (key === 'shellEnvVars' ? shellEnvVars : fallback),
	}),
	getAgentConfigsStore: () => ({
		get: (key: string, fallback?: unknown) => (key === 'configs' ? agentConfigs : fallback),
	}),
}));
vi.mock('../../main/utils/remote-git', () => ({
	execGitReadOnly: vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: '' })),
}));

import { resolveMemoryLayout } from '../../main/memory-location';
import { encodeClaudeProjectPath } from '../../shared/pathUtils';
import { getProviderProfileConfig } from '../../shared/providerProfiles';
import {
	qwenLegacyProjectKey,
	qwenProjectKey,
} from '../../shared/maestro-lib/providers/qwen-memory';

let tempDir: string;

describe('resolveMemoryLayout', () => {
	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-memory-location-'));
		sessions = [];
		agentConfigs = {};
		shellEnvVars = {};
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("reads a Codex agent's store under its own CODEX_HOME", async () => {
		const codexHome = path.join(tempDir, 'codex-b');
		const projectPath = path.join(tempDir, 'project');
		sessions = [
			{
				id: 'a1',
				toolType: 'codex',
				projectRoot: projectPath,
				customEnvVars: { CODEX_HOME: codexHome },
			},
		];
		const layout = await resolveMemoryLayout({ projectPath, toolType: 'codex', agentId: 'a1' });
		expect(layout.directoryPath).toBe(path.join(codexHome, 'memories'));
		expect(layout.scope).toBe('account');
	});

	it('shows the project memory an agent shares with Claude over its native store', async () => {
		const projectPath = path.join(tempDir, 'project');
		const shared = path.join(
			fs.realpathSync.native(tempDir),
			'claude',
			'projects',
			'-project',
			'memory'
		);
		sessions = [
			{
				id: 'a1',
				toolType: 'codex',
				projectRoot: projectPath,
				projectKnowledge: { memoryDirectory: shared },
			},
		];
		const layout = await resolveMemoryLayout({ projectPath, toolType: 'codex', agentId: 'a1' });
		expect(layout.directoryPath).toBe(shared);
		expect(layout.nested).toBe(false);
		// A link put there after the switch would show files nobody chose to share.
		fs.mkdirSync(path.join(tempDir, 'elsewhere'));
		fs.mkdirSync(path.dirname(shared), { recursive: true });
		fs.symlinkSync(path.join(tempDir, 'elsewhere'), shared, 'junction');
		await expect(
			resolveMemoryLayout({ projectPath, toolType: 'codex', agentId: 'a1' })
		).rejects.toThrow('leads somewhere else');
		// Back on Claude, its own location rules decide.
		sessions = [{ ...sessions[0], toolType: 'claude-code' }];
		expect(
			(await resolveMemoryLayout({ projectPath, toolType: 'claude-code', agentId: 'a1' }))
				.directoryPath
		).not.toBe(shared);
	});

	it('refuses a project path that is not the agent root', async () => {
		sessions = [{ id: 'a1', toolType: 'claude-code', projectRoot: path.join(tempDir, 'one') }];
		await expect(
			resolveMemoryLayout({
				projectPath: path.join(tempDir, 'two'),
				toolType: 'claude-code',
				agentId: 'a1',
			})
		).rejects.toThrow('Memory scope does not match');
	});

	it('refuses an SSH agent instead of reading local memory', async () => {
		const projectPath = path.join(tempDir, 'project');
		sessions = [
			{
				id: 'a1',
				toolType: 'claude-code',
				projectRoot: projectPath,
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
			},
		];
		await expect(
			resolveMemoryLayout({ projectPath, toolType: 'claude-code', agentId: 'a1' })
		).rejects.toThrow('SSH remote');
	});

	it("honors the Claude account's autoMemoryDirectory setting", async () => {
		const projectPath = path.join(tempDir, 'project');
		const claudeDir = path.join(tempDir, 'claude-b');
		fs.mkdirSync(claudeDir, { recursive: true });
		fs.writeFileSync(
			path.join(claudeDir, 'settings.json'),
			JSON.stringify({ autoMemoryDirectory: 'notes/memory' })
		);
		sessions = [
			{
				id: 'a1',
				toolType: 'claude-code',
				projectRoot: projectPath,
				customEnvVars: { CLAUDE_CONFIG_DIR: claudeDir },
			},
		];
		const layout = await resolveMemoryLayout({
			projectPath,
			toolType: 'claude-code',
			agentId: 'a1',
		});
		expect(layout.directoryPath).toBe(path.join(projectPath, 'notes', 'memory'));
	});

	describe("a repository's autoMemoryDirectory (project .claude/settings.json)", () => {
		const claudeSession = (projectPath: string, claudeDir: string) => [
			{
				id: 'a1',
				toolType: 'claude-code',
				projectRoot: projectPath,
				customEnvVars: { CLAUDE_CONFIG_DIR: claudeDir },
			},
		];
		const writeProjectSetting = (projectPath: string, directory: string) => {
			fs.mkdirSync(path.join(projectPath, '.claude'), { recursive: true });
			fs.writeFileSync(
				path.join(projectPath, '.claude', 'settings.json'),
				JSON.stringify({ autoMemoryDirectory: directory })
			);
		};

		it('is ignored when it points outside the project and the account folder', async () => {
			const projectPath = path.join(tempDir, 'project');
			const claudeDir = path.join(tempDir, 'claude-b');
			fs.mkdirSync(claudeDir, { recursive: true });
			writeProjectSetting(projectPath, path.join(tempDir, 'elsewhere'));
			sessions = claudeSession(projectPath, claudeDir);
			const layout = await resolveMemoryLayout({
				projectPath,
				toolType: 'claude-code',
				agentId: 'a1',
			});
			expect(layout.directoryPath).toBe(
				path.join(claudeDir, 'projects', encodeClaudeProjectPath(projectPath), 'memory')
			);
		});

		it('is honored when it stays inside the project', async () => {
			const projectPath = path.join(tempDir, 'project');
			const claudeDir = path.join(tempDir, 'claude-b');
			fs.mkdirSync(claudeDir, { recursive: true });
			writeProjectSetting(projectPath, 'docs/memory');
			sessions = claudeSession(projectPath, claudeDir);
			const layout = await resolveMemoryLayout({
				projectPath,
				toolType: 'claude-code',
				agentId: 'a1',
			});
			expect(layout.directoryPath).toBe(path.join(projectPath, 'docs', 'memory'));
		});
	});
	describe('Hermes', () => {
		const projectPath = () => path.join(tempDir, 'project');
		const hermesAgent = (fields: Record<string, unknown> = {}) => [
			{ id: 'h1', toolType: 'hermes', projectRoot: projectPath(), ...fields },
		];
		const resolveHermes = () =>
			resolveMemoryLayout({ projectPath: projectPath(), toolType: 'hermes', agentId: 'h1' });

		it("reads the agent's store under its own HERMES_HOME, with no new files", async () => {
			const home = path.join(tempDir, 'hermes-a');
			sessions = hermesAgent({ customEnvVars: { HERMES_HOME: home } });
			const layout = await resolveHermes();
			expect(layout.directoryPath).toBe(path.join(home, 'memories'));
			expect(layout.scope).toBe('account');
			expect(layout.allowsNewEntries).toBe(false);
		});

		it('reads HERMES_HOME from Settings -> Environment when the agent sets none', async () => {
			const home = path.join(tempDir, 'hermes-global');
			shellEnvVars = { HERMES_HOME: home };
			sessions = hermesAgent();
			expect((await resolveHermes()).directoryPath).toBe(path.join(home, 'memories'));
		});

		it('follows a -p profile in the agent custom args', async () => {
			const home = path.join(tempDir, 'hermes-root');
			sessions = hermesAgent({ customEnvVars: { HERMES_HOME: home }, customArgs: '-p work' });
			expect((await resolveHermes()).directoryPath).toBe(
				path.join(home, 'profiles', 'work', 'memories')
			);
		});

		it('falls back to the provider-level custom args', async () => {
			const home = path.join(tempDir, 'hermes-root');
			agentConfigs = { hermes: { customArgs: '--profile ops' } };
			sessions = hermesAgent({ customEnvVars: { HERMES_HOME: home } });
			expect((await resolveHermes()).directoryPath).toBe(
				path.join(home, 'profiles', 'ops', 'memories')
			);
		});

		it('follows the profile `hermes profile use` made sticky', async () => {
			const home = path.join(tempDir, 'hermes-root');
			fs.mkdirSync(home, { recursive: true });
			fs.writeFileSync(path.join(home, 'active_profile'), 'lab\n');
			sessions = hermesAgent({ customEnvVars: { HERMES_HOME: home } });
			expect((await resolveHermes()).directoryPath).toBe(
				path.join(home, 'profiles', 'lab', 'memories')
			);
		});

		it("uses Maestro's own HERMES_HOME with no agent to read", async () => {
			const home = path.join(tempDir, 'hermes-env');
			vi.stubEnv('HERMES_HOME', home);
			const layout = await resolveMemoryLayout({ projectPath: projectPath(), toolType: 'hermes' });
			expect(layout.directoryPath).toBe(path.join(home, 'memories'));
		});

		it('refuses an SSH Hermes agent instead of reading local memory', async () => {
			sessions = hermesAgent({ sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } });
			await expect(resolveHermes()).rejects.toThrow('SSH remote');
		});

		it('is not a provider account, so Hermes folders never show up as accounts', () => {
			expect(getProviderProfileConfig('hermes')).toBeUndefined();
		});
	});

	describe('Qwen Code', () => {
		const projectPath = () => path.join(tempDir, 'repo', 'app');
		const qwenAgent = (fields: Record<string, unknown> = {}) => [
			{ id: 'q1', toolType: 'qwen3-coder', projectRoot: projectPath(), ...fields },
		];
		const resolveQwen = () =>
			resolveMemoryLayout({ projectPath: projectPath(), toolType: 'qwen3-coder', agentId: 'q1' });

		it("reads the project's store under the agent's QWEN_CODE_MEMORY_BASE_DIR", async () => {
			const base = path.join(tempDir, 'qwen-mem');
			sessions = qwenAgent({ customEnvVars: { QWEN_CODE_MEMORY_BASE_DIR: base } });
			const layout = await resolveQwen();
			expect(layout.directoryPath).toBe(
				path.join(base, 'projects', qwenProjectKey(projectPath(), process.platform), 'memory')
			);
			expect(layout.scope).toBe('project');
			expect(layout.nested).toBe(true);
			// Qwen writes MEMORY.md itself, so the viewer never offers it as a new file.
			expect(layout.generatedIndex).toBe(true);
			expect(layout.isProtected('MEMORY.md')).toBe(true);
			expect(layout.isProtected('pinned/MEMORY.md')).toBe(false);
		});

		it('keeps the store in the project when Settings -> Environment sets QWEN_CODE_MEMORY_LOCAL=1', async () => {
			shellEnvVars = { QWEN_CODE_MEMORY_LOCAL: '1' };
			sessions = qwenAgent();
			expect((await resolveQwen()).directoryPath).toBe(path.join(projectPath(), '.qwen', 'memory'));
		});

		it('opens the store an older Qwen release keyed by the git root', async () => {
			const base = path.join(tempDir, 'qwen-home');
			const repo = path.join(tempDir, 'repo');
			const legacy = path.join(
				base,
				'projects',
				qwenLegacyProjectKey(repo, process.platform),
				'memory'
			);
			fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
			fs.mkdirSync(legacy, { recursive: true });
			sessions = qwenAgent({ customEnvVars: { QWEN_HOME: base } });
			expect((await resolveQwen()).directoryPath).toBe(legacy);
		});
	});
});
