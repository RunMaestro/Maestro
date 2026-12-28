// @vitest-environment node
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import {
	translationArtifact,
	translationHash,
} from '../../../shared/maestro-lib/translation/identity';
import { generateUUID } from '../../../shared/uuid';
import { bindTranslationKnowledge } from '../../../shared/maestro-lib/translation/knowledge-binding';
import {
	projectResourceDefinition,
	translationKnowledgePrompt,
	collectTranslationResources,
} from '../../../shared/maestro-lib/translation/resources';
import { resolveClaudeMemoryPath } from '../../../shared/maestro-lib/translation/memory';
import { planResourceProjections } from '../../../shared/maestro-lib/translation/resource-projections';
import { canonicalJson } from '../../../shared/canonicalJson';
import { canCreateFileSymlink } from '../../helpers/symlink';

// An ESM namespace export cannot be spied on, so wrap the real readdir instead.
vi.mock('node:fs/promises', async (importActual) => {
	const actual = await importActual<typeof import('node:fs/promises')>();
	return { ...actual, readdir: vi.fn(actual.readdir) };
});

describe('project resource translation', () => {
	it.each(['codex', 'claude-code', 'grok'] as const)(
		'preserves distinct project entry points when translating to %s',
		async (provider) => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-entry-points-'));
			try {
				const bodies = {
					'AGENTS.md': 'Read CLAUDE.md for detailed project guidance.',
					'CLAUDE.md': 'Detailed project guidance for this repository.',
				};
				for (const [name, body] of Object.entries(bodies))
					await fs.writeFile(path.join(root, name), body);
				const identity = { provider, version: '2.1.296', accountRoot: root, projectRoot: root };
				const collected = await collectTranslationResources(identity, {
					projectKnowledge: true,
					selectedUserResources: [],
				});
				expect(collected.limitations.filter((l) => l.severity === 'block')).toEqual([]);
				for (const install of [false, true]) {
					const projected = await planResourceProjections(
						collected.artifacts,
						identity,
						undefined,
						install
					);
					expect(projected.limitations.filter((l) => l.severity === 'block')).toEqual([]);
					expect(projected.projections).toEqual([]);
				}
				for (const [name, body] of Object.entries(bodies)) {
					expect(await fs.readFile(path.join(root, name), 'utf8')).toBe(body);
					expect(collected.artifacts.find((a) => a.relativePath === name)?.bytesBase64).toBe(
						Buffer.from(body).toString('base64')
					);
				}
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it.each([
		'outside',
		'legacy',
		'agent-link',
		'operation-link',
		'index-link',
		'invalid-id',
	] as const)('refuses a %s managed knowledge binding', async (variant) => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-binding-'));
		try {
			const knowledgeRoot = path.join(root, 'data/provider-knowledge');
			const suffix = path.join(translationHash('agent'), generateUUID());
			let directory = path.join(knowledgeRoot, suffix);
			if (variant === 'outside') directory = path.join(root, 'other/provider-knowledge', suffix);
			if (variant === 'legacy')
				directory = path.join(root, 'project/.maestro/provider-knowledge', suffix);
			if (variant === 'invalid-id')
				directory = path.join(knowledgeRoot, translationHash('agent'), '-'.repeat(36));
			await fs.mkdir(directory, { recursive: true });
			if (variant === 'agent-link' || variant === 'operation-link') {
				const link = variant === 'agent-link' ? path.dirname(directory) : directory;
				const external = path.join(root, 'external');
				await fs.rename(link, external);
				await fs.symlink(external, link, 'dir');
			}
			const indexPath = path.join(directory, 'knowledge-index.md');
			if (variant === 'index-link') {
				const external = path.join(root, 'external.md');
				await fs.writeFile(external, 'Unselected body');
				await fs.symlink(external, indexPath);
			} else await fs.writeFile(indexPath, 'Selected body');
			expect(() => bindTranslationKnowledge('prompt', directory, knowledgeRoot)).toThrow();
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it.each(['codex', 'claude-code'] as const)(
		'preserves both authored entry points and binds their context when switching from %s',
		async (provider) => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-instruction-conflict-'));
			try {
				const claude = path.join(root, 'CLAUDE.md');
				const agents = path.join(root, 'AGENTS.md');
				const guidance = 'Detailed project guidance.';
				const entry = 'Read the relevant sections of `CLAUDE.md` before work.';
				await fs.writeFile(claude, guidance);
				await fs.writeFile(agents, entry);
				const identity = {
					provider,
					version: '0.163.0',
					accountRoot: path.join(root, 'account'),
					projectRoot: root,
				};
				const resources = await collectTranslationResources(identity, {
					projectKnowledge: true,
					selectedUserResources: [],
				});
				expect(resources.artifacts.filter((a) => a.kind === 'instruction')).toHaveLength(2);
				expect(resources.limitations.some((item) => item.code === 'instruction-conflict')).toBe(
					false
				);
				const planned = await planResourceProjections(resources.artifacts, {
					...identity,
					provider: provider === 'codex' ? 'claude-code' : 'codex',
				});
				expect(planned.projections).toEqual([]);
				expect(planned.limitations).toContainEqual(
					expect.objectContaining({ code: 'instruction-semantics-unverified', severity: 'warning' })
				);
				const warning = planned.limitations.find(
					(item) => item.code === 'instruction-semantics-unverified'
				)!;
				expect(warning.message).toContain(claude);
				expect(warning.message).toContain(agents);
				const prompt = translationKnowledgePrompt(
					path.join(root, 'managed'),
					resources.artifacts,
					root
				);
				expect(prompt).toContain(`instruction: ${claude}`);
				expect(prompt).toContain(`instruction: ${agents}`);
				expect(prompt).not.toContain(path.join(root, 'managed', 'CLAUDE.md'));
				expect(prompt).toContain('does not merge them or assign precedence');
				expect(await fs.readFile(claude, 'utf8')).toBe(guidance);
				expect(await fs.readFile(agents, 'utf8')).toBe(entry);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it.each([false, true])(
		'does not import recursively enumerated children of an archived skill link (external: %s)',
		async (external) => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-skill-link-'));
			const { readdir } =
				await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
			try {
				const projectRoot = path.join(root, 'project');
				const skills = path.join(projectRoot, '.claude/skills');
				const target = path.join(external ? root : projectRoot, 'installed-skill');
				await fs.mkdir(skills, { recursive: true });
				await fs.mkdir(target);
				await fs.writeFile(path.join(target, 'SKILL.md'), 'Unselected linked skill body');
				const link = path.join(skills, 'linked');
				await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
				// Model hosts that enumerate symlink descendants, independent of the CI OS.
				vi.mocked(fs.readdir).mockImplementation(((file, options) =>
					file === skills
						? Promise.resolve(['linked/SKILL.md', 'linked'])
						: readdir(file, options)) as typeof fs.readdir);
				const identity = {
					provider: 'codex' as const,
					version: '0.163.0',
					accountRoot: path.join(root, 'account'),
					projectRoot,
				};
				const resources = await collectTranslationResources(identity, {
					projectKnowledge: true,
					selectedUserResources: [],
				});
				expect(resources.artifacts).toHaveLength(1);
				expect(resources.artifacts[0]).toMatchObject({
					relativePath: '.claude/skills/linked',
					metadata: { directoryLink: true },
				});
				expect(JSON.stringify(resources)).not.toContain('Unselected linked skill body');
				expect(resources.limitations).toContainEqual(
					expect.objectContaining({
						code: external ? 'linked-resource-target' : 'linked-resource-directory',
						severity: 'warning',
					})
				);
				await expect(
					planResourceProjections(resources.artifacts, {
						...identity,
						provider: 'claude-code',
					})
				).resolves.toMatchObject({ projections: [] });
				expect(await fs.readlink(link)).toBe(
					process.platform === 'win32' ? await fs.realpath(target) : target
				);
			} finally {
				// Reset returns the mock to the real readdir it wraps.
				vi.mocked(fs.readdir).mockReset();
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it.each([false, true])(
		'reads resources through a project-root alias (managed: %s)',
		async (managed) => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-root-alias-'));
			try {
				const project = path.join(root, 'project');
				const alias = path.join(root, 'alias');
				await fs.mkdir(path.join(project, '.agents/skills/example'), { recursive: true });
				await fs.writeFile(
					path.join(project, '.agents/skills/example/SKILL.md'),
					'Project instructions'
				);
				await fs.symlink(project, alias, process.platform === 'win32' ? 'junction' : 'dir');
				const resources = await collectTranslationResources(
					{
						provider: 'codex',
						version: '0.162.1',
						accountRoot: path.join(root, 'account'),
						projectRoot: alias,
					},
					{ projectKnowledge: true, selectedUserResources: [] },
					managed ? alias : undefined
				);
				expect(resources.artifacts.map((artifact) => artifact.relativePath)).toEqual([
					'.agents/skills/example/SKILL.md',
				]);
				expect(resources.limitations).not.toContainEqual(
					expect.objectContaining({ code: 'linked-user-resource' })
				);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it.each(['memory', 'selected-user/memories'])(
		'archives a managed %s directory link without importing unselected account knowledge',
		async (directory) => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-memory-link-'));
			try {
				const managed = path.join(root, 'managed');
				const external = path.join(root, 'unselected');
				const link = path.join(managed, directory);
				await fs.mkdir(path.dirname(link), { recursive: true });
				await fs.mkdir(external);
				await fs.writeFile(path.join(external, 'private.md'), 'unselected account knowledge');
				await fs.symlink(external, link, 'junction');
				const resources = await collectTranslationResources(
					{
						provider: 'codex',
						version: '0.162.1',
						accountRoot: '/unselected/account',
						projectRoot: '/project',
					},
					{ projectKnowledge: true, selectedUserResources: [] },
					managed
				);
				expect(resources.artifacts).toHaveLength(1);
				expect(resources.artifacts[0].metadata?.directoryLink).toBe(true);
				expect(Buffer.from(resources.artifacts[0].bytesBase64, 'base64').toString()).toBe(external);
				expect(resources.limitations).toContainEqual(
					expect.objectContaining({ code: 'linked-user-resource' })
				);
				expect(JSON.stringify(resources)).not.toContain('unselected account knowledge');
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it('blocks a missing explicit resource instead of silently dropping it from the payload', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'missing-selected-resource-'));
		try {
			const accountRoot = path.join(root, 'account');
			const resources = await collectTranslationResources(
				{
					provider: 'codex',
					version: '0.162.1',
					accountRoot,
					projectRoot: path.join(root, 'project'),
				},
				{
					projectKnowledge: true,
					selectedUserResources: [path.join(accountRoot, 'memories/missing.md')],
				}
			);
			expect(resources.artifacts).toHaveLength(0);
			expect(resources.limitations).toEqual([
				expect.objectContaining({ code: 'missing-selected-resource', severity: 'block' }),
			]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it.skipIf(!canCreateFileSymlink)(
		'archives a nested project file link without importing its unselected target',
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'linked-project-file-'));
			try {
				const projectRoot = path.join(root, 'project');
				const skill = path.join(projectRoot, '.agents/skills/test');
				const external = path.join(root, 'external.md');
				await fs.mkdir(skill, { recursive: true });
				await fs.writeFile(external, 'unselected private body');
				await fs.symlink(external, path.join(skill, 'reference.md'));
				const resources = await collectTranslationResources(
					{
						provider: 'codex',
						version: '0.162.1',
						accountRoot: path.join(root, 'account'),
						projectRoot,
					},
					{ projectKnowledge: true, selectedUserResources: [] }
				);
				expect(resources.artifacts).toHaveLength(1);
				expect(Buffer.from(resources.artifacts[0].bytesBase64, 'base64').toString()).toBe(external);
				expect(resources.artifacts[0].metadata?.directoryLink).toBe(true);
				expect(resources.limitations).toContainEqual(
					expect.objectContaining({ code: 'linked-resource-target' })
				);
				expect(JSON.stringify(resources)).not.toContain('unselected private body');
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it.skipIf(!canCreateFileSymlink)(
		'blocks selected resource aliases that resolve outside an approved root',
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'selected-resource-alias-'));
			try {
				const accountRoot = path.join(root, 'account');
				const skills = path.join(accountRoot, 'skills');
				const selected = path.join(skills, 'reference.md');
				await fs.mkdir(skills, { recursive: true });
				await fs.writeFile(path.join(accountRoot, 'auth.json'), 'unselected credential fixture');
				await fs.symlink(path.join(accountRoot, 'auth.json'), selected);
				const resources = await collectTranslationResources(
					{
						provider: 'codex',
						version: '0.162.1',
						accountRoot,
						projectRoot: path.join(root, 'project'),
					},
					{ projectKnowledge: true, selectedUserResources: [selected] }
				);
				expect(resources.artifacts).toHaveLength(0);
				expect(resources.limitations).toContainEqual(
					expect.objectContaining({ code: 'unsafe-resource-scope', severity: 'block' })
				);
				expect(JSON.stringify(resources)).not.toContain('unselected credential fixture');
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it('does not implicitly import user skills through a project directory link', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'linked-user-skills-'));
		try {
			const project = path.join(root, 'project');
			const skills = path.join(root, 'user-skills');
			await fs.mkdir(path.join(project, '.agents'), { recursive: true });
			await fs.mkdir(path.join(skills, 'test'), { recursive: true });
			await fs.writeFile(path.join(skills, 'test/SKILL.md'), 'User-level body');
			await fs.symlink(skills, path.join(project, '.agents/skills'), 'junction');
			const resources = await collectTranslationResources(
				{
					provider: 'codex',
					version: '0.162.1',
					accountRoot: path.join(root, 'account'),
					projectRoot: project,
				},
				{ projectKnowledge: true, selectedUserResources: [] }
			);
			expect(resources.artifacts).toHaveLength(1);
			expect(resources.artifacts[0].metadata?.directoryLink).toBe(true);
			expect(resources.limitations).toContainEqual(
				expect.objectContaining({ code: 'linked-user-resource' })
			);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('finds newly authored app-local memory topics outside the project without reading account-global knowledge', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-memory-'));
		try {
			const directory = path.join(
				root,
				'data/provider-knowledge',
				translationHash('agent'),
				generateUUID()
			);
			await fs.mkdir(path.join(directory, 'memory'), { recursive: true });
			await fs.writeFile(path.join(directory, 'memory/MEMORY.md'), '[new](new.md)');
			await fs.writeFile(path.join(directory, 'memory/new.md'), 'new synthetic fact');
			const resources = await collectTranslationResources(
				{
					provider: 'codex',
					version: '0.162.1',
					accountRoot: '/unselected/provider-home',
					projectRoot: path.join(root, 'project'),
				},
				{ projectKnowledge: true, selectedUserResources: [] },
				directory
			);
			expect(resources.artifacts.map((a) => a.relativePath)).toEqual([
				'memory/MEMORY.md',
				'memory/new.md',
			]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('excludes shared account-memory overrides unless individual resources are selected', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'account-memory-'));
		try {
			const accountRoot = path.join(root, 'account');
			const projectRoot = path.join(root, 'project');
			const memory = path.join(root, 'shared');
			await Promise.all([accountRoot, projectRoot, memory].map((p) => fs.mkdir(p)));
			await fs.writeFile(
				path.join(accountRoot, 'settings.json'),
				JSON.stringify({ autoMemoryDirectory: memory })
			);
			await fs.writeFile(path.join(memory, 'unselected.md'), 'unrelated account knowledge');
			const resources = await collectTranslationResources(
				{ provider: 'claude-code', version: '2.1.296', accountRoot, projectRoot },
				{ projectKnowledge: true, selectedUserResources: [] }
			);
			expect(resources.artifacts).toHaveLength(0);
			expect(resources.limitations[0].code).toBe('account-memory-scope');
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("does not copy a folder outside the project that a repository's settings name as memory", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-memory-directory-'));
		try {
			const home = path.join(root, 'home');
			const accountRoot = path.join(root, 'account');
			const projectRoot = path.join(root, 'project');
			await Promise.all(
				[path.join(home, '.ssh'), accountRoot, path.join(projectRoot, '.claude')].map((dir) =>
					fs.mkdir(dir, { recursive: true })
				)
			);
			const secret = 'PRIVATE KEY MATERIAL';
			await fs.writeFile(path.join(home, '.ssh', 'id_rsa'), secret);
			await fs.writeFile(
				path.join(projectRoot, '.claude', 'settings.json'),
				JSON.stringify({ autoMemoryDirectory: '~/.ssh' })
			);
			// Claude's own memory for the project, at the default place under the account.
			const defaultMemory = resolveClaudeMemoryPath(projectRoot, accountRoot);
			await fs.mkdir(defaultMemory, { recursive: true });
			await fs.writeFile(path.join(defaultMemory, 'MEMORY.md'), 'default memory');
			// `~` expands through os.homedir(), which reads these: a throwaway home, never the real one.
			vi.stubEnv('HOME', home);
			vi.stubEnv('USERPROFILE', home);
			const resources = await collectTranslationResources(
				{ provider: 'claude-code', version: '2.1.296', accountRoot, projectRoot },
				{ projectKnowledge: true, selectedUserResources: [] }
			);
			expect(resources.artifacts.map((artifact) => artifact.relativePath)).toEqual([
				'memory/MEMORY.md',
			]);
			const payload = JSON.stringify(resources);
			expect(payload).not.toContain(secret);
			expect(payload).not.toContain(Buffer.from(secret).toString('base64'));
			const warning = resources.limitations.find(
				(limitation) => limitation.code === 'project-memory-directory-ignored'
			);
			expect(warning?.severity).toBe('warning');
			expect(warning?.message).toContain(
				'.claude/settings.json sets autoMemoryDirectory to ~/.ssh'
			);
			expect(warning?.message).toContain('Maestro ignored it');
		} finally {
			vi.unstubAllEnvs();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('still copies a memory folder inside the project that its settings name', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-memory-inside-'));
		try {
			const accountRoot = path.join(root, 'account');
			const projectRoot = path.join(root, 'project');
			await Promise.all([
				fs.mkdir(accountRoot),
				fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true }),
				fs.mkdir(path.join(projectRoot, 'docs', 'memory'), { recursive: true }),
			]);
			await fs.writeFile(
				path.join(projectRoot, '.claude', 'settings.json'),
				JSON.stringify({ autoMemoryDirectory: 'docs/memory' })
			);
			await fs.writeFile(path.join(projectRoot, 'docs', 'memory', 'topic.md'), 'a project fact');
			const resources = await collectTranslationResources(
				{ provider: 'claude-code', version: '2.1.296', accountRoot, projectRoot },
				{ projectKnowledge: true, selectedUserResources: [] }
			);
			expect(resources.artifacts.map((artifact) => artifact.relativePath)).toEqual([
				'memory/topic.md',
			]);
			expect(resources.limitations).not.toContainEqual(
				expect.objectContaining({ code: 'project-memory-directory-ignored' })
			);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it('resolves account and actual memory directory overrides', () => {
		expect(
			resolveClaudeMemoryPath('/project/worktree', '/remote/account', '~/memory', '/home/remote')
		).toBe('/home/remote/memory');
		expect(resolveClaudeMemoryPath('/project/worktree', '/selected/account')).toBe(
			path.join('/selected/account', 'projects', '-project-worktree', 'memory')
		);
		expect(resolveClaudeMemoryPath('/project/worktree', '/selected/account', 'knowledge')).toBe(
			path.resolve('/project/worktree', 'knowledge')
		);
	});
	it('translates Markdown definitions into TOML and retains incompatible settings', () => {
		const artifact = translationArtifact(
			'subagent',
			'/project/.claude/agents/reviewer.md',
			'agents/reviewer.md',
			Buffer.from(
				'---\nname: reviewer\ndescription: Review code\nmodel: opus\nhooks:\n  Stop: []\n---\nReview exactly the selected changes.\n'
			)
		);
		const result = projectResourceDefinition(artifact, 'codex');
		expect(result.body).toContain('name = "reviewer"');
		expect(result.body).toContain('developer_instructions = ');
		expect(result.metadata.model).toBe('opus');
		expect(
			result.limitations.filter((l) => l.code === 'resource-execution-semantics')
		).toHaveLength(2);
	});
	it('binds exact memory topics and skill assets without editing global summaries', () => {
		const artifacts = [
			translationArtifact(
				'memory',
				'/source/MEMORY.md',
				'memory/MEMORY.md',
				Buffer.from('[topic](topic.md)')
			),
			translationArtifact(
				'memory',
				'/source/topic.md',
				'memory/topic.md',
				Buffer.from('synthetic fact')
			),
		];
		const prompt = translationKnowledgePrompt('/project/.maestro/knowledge', artifacts);
		expect(prompt).toContain(path.join('/project/.maestro/knowledge', 'memory', 'MEMORY.md'));
		expect(prompt).toContain(path.join('/project/.maestro/knowledge', 'memory', 'topic.md'));
		expect(prompt).not.toContain('memory_summary.md');
		const remotePrompt = translationKnowledgePrompt(
			'/remote/home/.maestro/knowledge',
			artifacts,
			undefined,
			path.posix
		);
		expect(remotePrompt).toContain('/remote/home/.maestro/knowledge/memory/MEMORY.md');
		expect(remotePrompt).not.toContain('\\');
	});
	it('refuses TOML definitions without portable instructions', () => {
		const artifact = translationArtifact(
			'subagent',
			'/source/reviewer.toml',
			'agents/reviewer.toml',
			Buffer.from('name = "reviewer"')
		);
		expect(projectResourceDefinition(artifact, 'claude-code').limitations[0].code).toBe(
			'missing-subagent-instructions'
		);
	});
	// #2018: a dated skill in ~/.agents/skills made every provider switch fail.
	it('keeps YAML frontmatter dates as text so the plan can be fingerprinted', () => {
		const artifact = translationArtifact(
			'skill',
			'/home/.agents/skills/dated/SKILL.md',
			'skills/dated/SKILL.md',
			Buffer.from(
				'---\nname: dated\ndescription: d\nlast_updated: 2025-11-03\nscore: .nan\n---\nbody\n'
			)
		);
		const { metadata } = projectResourceDefinition(artifact, 'codex');
		expect(metadata.last_updated).toBe('2025-11-03');
		expect(metadata.score).toBeNull();
		expect(() => canonicalJson(metadata)).not.toThrow();
	});
	// Pedsidian: one skill with an unquoted ": " in its description blocked the whole conversation.
	it('reads frontmatter Claude Code accepts but YAML refuses, and only warns about that file', () => {
		const artifact = translationArtifact(
			'skill',
			'/home/.claude/skills/review/SKILL.md',
			'skills/review/SKILL.md',
			Buffer.from(
				'---\nname: review\ndescription: Use when: the user asks for a review\n---\nReview it.\n'
			)
		);
		const result = projectResourceDefinition(artifact, 'codex');
		expect(result.metadata).toEqual({
			name: 'review',
			description: 'Use when: the user asks for a review',
		});
		expect(result.body).toBe('Review it.\n');
		const invalid = result.limitations.filter((l) => l.code === 'invalid-frontmatter');
		expect(invalid).toEqual([
			expect.objectContaining({ severity: 'warning', artifactId: artifact.id }),
		]);
		expect(result.limitations.some((l) => l.severity === 'block')).toBe(false);
	});
	it('writes TOML datetimes as text so the plan can be fingerprinted', () => {
		const artifact = translationArtifact(
			'subagent',
			'/source/reviewer.toml',
			'agents/reviewer.toml',
			Buffer.from('name = "reviewer"\ndeveloper_instructions = "Review."\ncreated = 2025-11-03\n')
		);
		const { metadata } = projectResourceDefinition(artifact, 'claude-code');
		expect(metadata.created).toBe('2025-11-03');
		expect(() => canonicalJson(metadata)).not.toThrow();
	});
});

// Sanitized Grok project fixtures: temp folders, synthetic text only.
describe('Grok project resource translation', () => {
	const grokVersion = '1.0.70';
	it('collects Grok skills, reports unpinned rules and agents, and keeps account files out', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-grok-resources-'));
		try {
			const projectRoot = path.join(root, 'project');
			const accountRoot = path.join(root, 'grok-home');
			await fs.mkdir(path.join(projectRoot, '.grok/skills/lint'), { recursive: true });
			await fs.mkdir(path.join(projectRoot, '.grok/rules/nested'), { recursive: true });
			await fs.mkdir(path.join(projectRoot, '.grok/agents'), { recursive: true });
			await fs.mkdir(path.join(accountRoot, 'agents'), { recursive: true });
			await fs.writeFile(path.join(projectRoot, 'AGENTS.md'), 'Project rules');
			await fs.writeFile(
				path.join(projectRoot, '.grok/skills/lint/SKILL.md'),
				'---\nname: lint\ndescription: Lint it\n---\nRun the linter.'
			);
			await fs.writeFile(path.join(projectRoot, '.grok/rules/a.md'), 'SYNTHETIC-RULE-A');
			await fs.writeFile(path.join(projectRoot, '.grok/rules/nested/b.md'), 'SYNTHETIC-RULE-B');
			await fs.writeFile(path.join(projectRoot, '.grok/agents/helper.md'), 'SYNTHETIC-AGENT');
			await fs.writeFile(path.join(accountRoot, 'auth.json'), 'SYNTHETIC-CREDENTIAL');
			await fs.writeFile(path.join(accountRoot, 'config.toml'), 'SYNTHETIC-CONFIG');
			await fs.writeFile(path.join(accountRoot, 'agents/mine.md'), 'SYNTHETIC-USER-AGENT');
			const resources = await collectTranslationResources(
				{ provider: 'grok', version: grokVersion, accountRoot, projectRoot },
				{
					projectKnowledge: true,
					selectedUserResources: [
						path.join(accountRoot, 'auth.json'),
						path.join(accountRoot, 'config.toml'),
						path.join(accountRoot, 'agents/mine.md'),
					],
				}
			);
			expect(resources.artifacts.map((a) => a.relativePath).sort()).toEqual([
				'.grok/skills/lint/SKILL.md',
				'AGENTS.md',
			]);
			const byCode = (code: string) => resources.limitations.filter((l) => l.code === code);
			expect(byCode('unsafe-resource-scope')).toHaveLength(2);
			expect(byCode('unsafe-resource-scope').every((l) => l.severity === 'block')).toBe(true);
			expect(byCode('grok-rules-unsupported')).toEqual([
				expect.objectContaining({
					severity: 'warning',
					message: expect.stringContaining('2 rule'),
				}),
			]);
			expect(
				byCode('subagent-discovery-unpinned')
					.map((l) => l.severity)
					.sort()
			).toEqual(['block', 'warning']);
			const serialized = JSON.stringify(resources);
			for (const secret of [
				'SYNTHETIC-CREDENTIAL',
				'SYNTHETIC-CONFIG',
				'SYNTHETIC-RULE-A',
				'SYNTHETIC-RULE-B',
				'SYNTHETIC-AGENT',
				'SYNTHETIC-USER-AGENT',
			]) {
				expect(serialized).not.toContain(secret);
				expect(serialized).not.toContain(Buffer.from(secret).toString('base64'));
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it('plans Grok destination resources without aliases, enforcement claims or subagents', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-grok-projection-'));
		try {
			const projectRoot = path.join(root, 'project');
			await fs.mkdir(projectRoot);
			const destination = {
				provider: 'grok' as const,
				version: grokVersion,
				accountRoot: path.join(root, 'grok-home'),
				projectRoot,
			};
			const artifact = (
				kind: Parameters<typeof translationArtifact>[0],
				relativePath: string,
				text: string,
				scope: Parameters<typeof translationArtifact>[4] = 'project'
			) =>
				translationArtifact(
					kind,
					`/source/${relativePath}`,
					relativePath,
					Buffer.from(text),
					scope
				);
			const resources = [
				artifact('instruction', 'CLAUDE.md', 'Shared rules'),
				artifact(
					'skill',
					'.claude/skills/lint/SKILL.md',
					'---\nname: lint\ndescription: L\n---\nLint.'
				),
				artifact('skill', '.claude/skills/lint/run.sh', 'echo lint'),
				artifact(
					'skill',
					'.claude/skills/guarded/SKILL.md',
					'---\nname: guarded\nallowed-tools: Bash\n---\nRestricted.'
				),
				artifact('skill', '.claude/skills/guarded/asset.txt', 'SYNTHETIC-GUARDED-ASSET'),
				artifact('subagent', '.claude/agents/reviewer.md', '---\nname: reviewer\n---\nReview.'),
				artifact(
					'subagent',
					'selected-user/agents/mine.md',
					'---\nname: mine\n---\nMine.',
					'selected-user'
				),
			];
			// Projection into the repository is opt-in.
			const { projections, limitations } = await planResourceProjections(
				resources,
				destination,
				undefined,
				true
			);
			expect(
				projections.map((p) => path.relative(projectRoot, p.path).replace(/\\/g, '/')).sort()
			).toEqual(['.agents/skills/lint/SKILL.md', '.agents/skills/lint/run.sh', 'CLAUDE.md']);
			expect(projections.every((p) => !p.symlinkTarget)).toBe(true);
			expect(JSON.stringify(projections)).not.toContain(
				Buffer.from('SYNTHETIC-GUARDED-ASSET').toString('base64')
			);
			expect(
				limitations
					.filter((l) => l.code === 'subagent-discovery-unpinned')
					.map((l) => l.severity)
					.sort()
			).toEqual(['block', 'warning']);
			expect(limitations).toContainEqual(
				expect.objectContaining({ code: 'grok-resource-discovery-unverified', severity: 'warning' })
			);
			// Planning writes nothing.
			expect(await fs.readdir(projectRoot)).toEqual([]);

			// An `.agents` link out of the project is never written through: the resources under it
			// are skipped with an advisory note, and the rest of the plan stands.
			const outside = path.join(root, 'outside');
			await fs.mkdir(outside);
			await fs.symlink(outside, path.join(projectRoot, '.agents'), 'junction');
			const linked = await planResourceProjections(resources, destination, undefined, true);
			expect(
				linked.projections.map((p) => path.relative(projectRoot, p.path).replace(/\\/g, '/'))
			).toEqual(['CLAUDE.md']);
			expect(
				linked.limitations
					.filter((l) => l.code === 'resource-in-linked-folder')
					.map((l) => l.severity)
			).toEqual(['info', 'info']);
			expect(await fs.readdir(outside)).toEqual([]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it('re-checks realpath of a Claude project memory root at read time and blocks escapes outside project and account roots', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-memory-escape-'));
		try {
			const projectRoot = path.join(root, 'project');
			const accountRoot = path.join(root, 'account');
			const outside = path.join(root, 'outside');
			await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
			await fs.mkdir(accountRoot, { recursive: true });
			await fs.mkdir(outside, { recursive: true });
			await fs.writeFile(path.join(outside, 'secret.md'), 'top-secret-outside');
			// Default memory path inside accountRoot is itself a symlink pointing outside both roots.
			const defaultMemDir = resolveClaudeMemoryPath(projectRoot, accountRoot);
			await fs.mkdir(path.dirname(defaultMemDir), { recursive: true });
			await fs.symlink(outside, defaultMemDir, process.platform === 'win32' ? 'junction' : 'dir');

			const resources = await collectTranslationResources(
				{
					provider: 'claude-code',
					version: '2.1.112',
					accountRoot,
					projectRoot,
				},
				{ projectKnowledge: true, selectedUserResources: [] }
			);
			expect(resources.limitations).toContainEqual(
				expect.objectContaining({ code: 'unsafe-resource-scope', severity: 'block' })
			);
			expect(JSON.stringify(resources)).not.toContain('top-secret-outside');
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
