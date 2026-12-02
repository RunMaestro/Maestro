/**
 * Tests for memory-location.ts - which store a Memory Viewer request resolves to.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { filterLiveAgents } from '../../shared/agentVisibility';

let sessions: Array<Record<string, unknown>> = [];
let encoreFeatures: { pianola: boolean };

vi.mock('../../main/stores/instances', () => ({ isInitialized: () => true }));
vi.mock('../../main/stores/getters', () => ({
	getSessionsStore: () => ({ get: () => sessions }),
	getLiveSessions: () => filterLiveAgents(sessions, encoreFeatures),
	getSettingsStore: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
	getAgentConfigsStore: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
}));
vi.mock('../../main/utils/remote-git', () => ({
	execGitReadOnly: vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: '' })),
}));

import {
	createMemoryCommandSourceResolver,
	readMemoryCommandSource,
} from '../../main/agents/memory-command-source';
import type { SessionInfo } from '../../shared/types';
import { memoryLocationIdentity, resolveMemoryLayout } from '../../main/memory-location';
import { getLiveSessions } from '../../main/stores/getters';
import { encodeClaudeProjectPath } from '../../shared/pathUtils';

let tempDir: string;

describe('resolveMemoryLayout', () => {
	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-memory-location-'));
		sessions = [];
		encoreFeatures = { pianola: true };
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it('rejects a dormant Pianola as a draft source and preserves the ordinary viewer layout', async () => {
		const projectPath = path.join(tempDir, 'project');
		const account = path.join(tempDir, 'pianola-fixture');
		const target = { agentId: 'pianola-source', toolType: 'codex', projectPath };
		sessions = [
			{
				id: target.agentId,
				isPianola: true,
				toolType: target.toolType,
				projectRoot: projectPath,
				customEnvVars: { CODEX_HOME: account },
			},
		];
		const draftSource = createMemoryCommandSourceResolver(
			(id) =>
				getLiveSessions().find((session) => session.id === id) as unknown as
					| SessionInfo
					| undefined,
			resolveMemoryLayout
		);
		expect(await draftSource(target.agentId)).toMatchObject({ codexHome: account });
		expect(memoryLocationIdentity(target.agentId)).toEqual(expect.any(String));
		encoreFeatures.pianola = false;
		await expect(draftSource(target.agentId)).rejects.toThrow('Memory source agent not found');
		expect(() => memoryLocationIdentity(target.agentId)).toThrow('MemoryCommandPreflightDenied');
		expect(await resolveMemoryLayout(target)).toMatchObject({
			directoryPath: path.join(account, 'memories'),
		});
	});

	it('reads the same app-owned account and workspace inputs synchronously and rejects an ownership change', async () => {
		const projectPath = path.join(tempDir, 'project');
		const initial = {
			id: 'source',
			toolType: 'codex',
			projectRoot: projectPath,
			customEnvVars: { CODEX_HOME: path.join(tempDir, 'first-account') },
		};
		sessions = [initial];
		const first = memoryLocationIdentity('source');
		sessions = [{ ...initial }];
		expect(memoryLocationIdentity('source')).toBe(first);
		const secondHome = path.join(tempDir, 'second-account');
		sessions = [{ ...initial, customEnvVars: { CODEX_HOME: secondHome } }];
		expect(memoryLocationIdentity('source')).not.toBe(first);
		expect(
			await resolveMemoryLayout({ projectPath, toolType: 'codex', agentId: 'source' })
		).toMatchObject({
			directoryPath: path.join(secondHome, 'memories'),
		});
		sessions = [{ ...initial, sessionSshRemoteConfig: { enabled: true } }];
		expect(() => memoryLocationIdentity('source')).toThrow(/SSH remote/);
		sessions = [];
		expect(() => memoryLocationIdentity('source')).toThrow('MemoryCommandPreflightDenied');
	});

	it.each(['direct', 'alias'])(
		"reads a Codex agent's store under its own CODEX_HOME (%s)",
		async (mode) => {
			const codexHome = path.join(tempDir, 'codex-b');
			if (mode === 'alias') {
				const realHome = path.join(tempDir, 'Codex Account');
				fs.mkdirSync(realHome);
				fs.symlinkSync(realHome, codexHome, 'junction');
			}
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
			const resolveSource = createMemoryCommandSourceResolver(
				(id) => sessions.find((s) => s.id === id) as unknown as SessionInfo,
				resolveMemoryLayout
			);
			const source = await resolveSource('a1');
			expect(source).toMatchObject({ codexHome });
			fs.mkdirSync(layout.directoryPath, { recursive: true });
			fs.writeFileSync(path.join(layout.directoryPath, 'memory_summary.md'), 'Account B memory');
			expect(await readMemoryCommandSource(source, 'memory_summary.md')).toMatchObject({
				content: 'Account B memory',
				sourceRef: {
					sourceAgentId: 'a1',
					codexHome,
					// Match the reader's async realpath: sync resolution can retain Windows short paths.
					memoryRoot: await fs.promises.realpath(layout.directoryPath),
				},
			});
		}
	);

	it('prefers the translation-managed knowledge directory over the native store', async () => {
		const projectPath = path.join(tempDir, 'project');
		const managed = path.join(projectPath, '.maestro', 'knowledge');
		sessions = [
			{
				id: 'a1',
				toolType: 'codex',
				projectRoot: projectPath,
				providerTranslationKnowledgeDirectory: managed,
			},
		];
		const layout = await resolveMemoryLayout({ projectPath, toolType: 'codex', agentId: 'a1' });
		expect(layout.directoryPath).toBe(path.join(managed, 'memory'));
		expect(layout.nested).toBe(false);
		const resolveSource = createMemoryCommandSourceResolver(
			(id) => sessions.find((s) => s.id === id) as unknown as SessionInfo,
			resolveMemoryLayout
		);
		fs.mkdirSync(layout.directoryPath, { recursive: true });
		fs.writeFileSync(path.join(layout.directoryPath, 'memory.md'), 'Bound project knowledge');
		await expect(
			readMemoryCommandSource(await resolveSource('a1'), 'memory.md')
		).resolves.toMatchObject({
			content: 'Bound project knowledge',
			sourceRef: { provider: 'codex', kind: 'translated-knowledge' },
		});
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
});
