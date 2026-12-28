// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { generateUUID } from '../../../shared/uuid';
import {
	translationArtifact,
	translationHash,
} from '../../../shared/maestro-lib/translation/identity';
import {
	planResourceProjections,
	assertTranslationTarget,
} from '../../../shared/maestro-lib/translation/resource-projections';
import {
	bindTranslationKnowledge,
	TRANSLATION_KNOWLEDGE_ENV_VAR,
} from '../../../shared/maestro-lib/translation/knowledge-binding';
import { buildAgentLaunchPlan } from '../../../shared/maestro-lib/launch/launch-plan';
import { translationKnowledgePrompt } from '../../../shared/maestro-lib/translation/resources';
import { canCreateFileSymlink } from '../../helpers/symlink';

describe('native project discovery and shared launch binding', () => {
	it('reports native resources without staging them by default, even when a native file conflicts', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-opt-in-'));
		try {
			await fs.writeFile(path.join(root, 'AGENTS.md'), 'User-owned instructions');
			const resources = [
				translationArtifact(
					'instruction',
					'/source/CLAUDE.md',
					'CLAUDE.md',
					Buffer.from('Source instructions')
				),
				translationArtifact(
					'skill',
					'/source/SKILL.md',
					'.claude/skills/test/SKILL.md',
					Buffer.from('---\nname: test\n---\nSkill body')
				),
				translationArtifact(
					'subagent',
					'/source/reviewer.md',
					'.claude/agents/reviewer.md',
					Buffer.from('---\nname: reviewer\n---\nReview code')
				),
			];
			const result = await planResourceProjections(resources, {
				provider: 'codex',
				version: '0.162.1',
				accountRoot: '/isolated/codex',
				projectRoot: root,
			});
			expect(result.projections).toEqual([]);
			expect(result.limitations).toHaveLength(1);
			expect(result.limitations[0]).toMatchObject({
				code: 'resource-not-projected',
				severity: 'info',
			});
			for (const file of [
				'AGENTS.md',
				'.agents/skills/test/SKILL.md',
				'.codex/agents/reviewer.toml',
			])
				expect(result.limitations[0].message).toContain(file);
			expect(await fs.readdir(root)).toEqual(['AGENTS.md']);
			expect(await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8')).toBe(
				'User-owned instructions'
			);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('retains contradictory bodies as separate files and discloses the semantic limit', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-distinct-instructions-'));
		try {
			const resources = [
				translationArtifact(
					'instruction',
					'/source/CLAUDE.md',
					'CLAUDE.md',
					Buffer.from('Always run tests.')
				),
				translationArtifact(
					'instruction',
					'/source/AGENTS.md',
					'AGENTS.md',
					Buffer.from('Never run tests.')
				),
			];
			const destination = {
				provider: 'codex' as const,
				version: '0.163.0',
				accountRoot: root,
				projectRoot: root,
			};
			// Installing into the project is opt-in on this branch; the routing is what is under test.
			const planned = await planResourceProjections(resources, destination, undefined, true);
			expect(planned.projections.map((p) => path.basename(p.path))).toEqual([
				'CLAUDE.md',
				'AGENTS.md',
			]);
			expect(planned.projections.map((p) => p.bytesBase64)).toEqual(
				resources.map((a) => a.bytesBase64)
			);
			expect(planned.projections.every((p) => !p.symlinkTarget)).toBe(true);
			expect(planned.limitations).toContainEqual(
				expect.objectContaining({
					code: 'instruction-semantics-unverified',
					severity: 'warning',
					message: expect.stringContaining('resolve contradictory instructions'),
				})
			);
			// A later authored change at the same path still blocks.
			// The warning cannot authorize overwrite.
			await fs.writeFile(path.join(root, 'AGENTS.md'), 'Later authored rules.');
			const conflict = await planResourceProjections(resources, destination, undefined, true);
			expect(conflict.limitations).toContainEqual(
				expect.objectContaining({ code: 'instruction-conflict', severity: 'block' })
			);
			expect(conflict.projections.some((p) => p.path === path.join(root, 'AGENTS.md'))).toBe(false);
			expect(await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8')).toBe('Later authored rules.');
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it.skipIf(!canCreateFileSymlink)(
		'rejects a file alias outside the selected root while permitting canonical aliases inside it',
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-leaf-alias-'));
			try {
				const project = path.join(root, 'project');
				await fs.mkdir(project);
				const external = path.join(root, 'external.md');
				await fs.writeFile(external, 'unselected body');
				await fs.writeFile(path.join(project, 'CLAUDE.md'), 'project instructions');
				await fs.symlink(external, path.join(project, 'external-alias.md'));
				await fs.symlink('CLAUDE.md', path.join(project, 'AGENTS.md'));
				await expect(
					assertTranslationTarget(path.join(project, 'external-alias.md'), project)
				).rejects.toThrow('symlink');
				await expect(
					assertTranslationTarget(path.join(project, 'AGENTS.md'), project)
				).resolves.toBeUndefined();
				expect(await fs.readFile(external, 'utf8')).toBe('unselected body');
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it('skips all assets of an incompatible skill and retains owner execute for portable assets', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-assets-'));
		try {
			const header = translationArtifact(
				'skill',
				'/source/SKILL.md',
				'.claude/skills/test/SKILL.md',
				Buffer.from('---\nname: test\nallowed-tools: Read\n---\nBody.')
			);
			const script = {
				...translationArtifact(
					'skill',
					'/source/run.sh',
					'.claude/skills/test/run.sh',
					Buffer.from('echo test')
				),
				mode: 0o700,
			};
			const destination = {
				provider: 'codex' as const,
				version: '0.162.1',
				accountRoot: '/isolated/codex',
				projectRoot: root,
			};
			expect(
				(await planResourceProjections([script, header], destination, undefined, true)).projections
			).toHaveLength(0);
			expect(
				(await planResourceProjections([script], destination, undefined, true)).projections[0].mode
			).toBe(0o700);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('plans a native Codex definition without writing it or broadening tool restrictions', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-resource-'));
		try {
			const resource = translationArtifact(
				'subagent',
				path.join(root, 'reviewer.md'),
				'.claude/agents/reviewer.md',
				Buffer.from('---\nname: reviewer\ndescription: Review changes\n---\nReview selected code.')
			);
			const destination = {
				provider: 'codex' as const,
				version: '0.162.1',
				accountRoot: path.join(root, 'codex'),
				projectRoot: root,
			};
			const planned = await planResourceProjections([resource], destination, undefined, true);
			expect(planned.projections[0].path).toBe(path.join(root, '.codex/agents/reviewer.toml'));
			expect(Buffer.from(planned.projections[0].bytesBase64, 'base64').toString()).toContain(
				'developer_instructions'
			);
			await expect(fs.stat(planned.projections[0].path)).rejects.toMatchObject({ code: 'ENOENT' });
			const restricted = translationArtifact(
				'subagent',
				resource.sourcePath,
				resource.relativePath,
				Buffer.from('---\nname: reviewer\ntools: Read\n---\nRead only.')
			);
			expect(
				(await planResourceProjections([restricted], destination, undefined, true)).projections
			).toHaveLength(0);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('blocks a user-owned conflict instead of overwriting the native resource', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-conflict-'));
		try {
			const file = path.join(root, '.agents/skills/test/SKILL.md');
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, 'user-owned distinct body');
			const resource = translationArtifact(
				'skill',
				'/source/SKILL.md',
				'.claude/skills/test/SKILL.md',
				Buffer.from('---\nname: test\ndescription: Test\n---\nImported body.')
			);
			const plan = await planResourceProjections(
				[resource],
				{
					provider: 'codex',
					version: '0.162.1',
					accountRoot: '/isolated/codex',
					projectRoot: root,
				},
				undefined,
				true
			);
			expect(plan.limitations).toMatchObject([
				{ code: 'native-resource-conflict', severity: 'block' },
			]);
			expect(await fs.readFile(file, 'utf8')).toBe('user-owned distinct body');
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('skips a native resource inside a folder linked in from outside the project', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-symlink-'));
		try {
			const project = path.join(root, 'project');
			const external = path.join(root, 'external');
			await fs.mkdir(project);
			await fs.mkdir(external);
			await fs.symlink(external, path.join(project, '.agents'), 'junction');
			const resource = translationArtifact(
				'skill',
				'/source/SKILL.md',
				'.claude/skills/test/SKILL.md',
				Buffer.from('---\nname: test\n---\nBody.')
			);
			const plan = await planResourceProjections(
				[resource],
				{
					provider: 'codex',
					version: '0.162.1',
					accountRoot: '/isolated/codex',
					projectRoot: project,
				},
				undefined,
				true
			);
			expect(plan.projections).toEqual([]);
			expect(plan.limitations).toEqual([
				expect.objectContaining({
					code: 'resource-in-linked-folder',
					severity: 'info',
					artifactId: resource.id,
				}),
			]);
			// The check that refuses a write through the link is not weakened.
			await expect(
				assertTranslationTarget(path.join(project, '.agents/skills/test/SKILL.md'), project)
			).rejects.toThrow('symlink');
			expect(await fs.readdir(external)).toEqual([]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('leaves a skill a package linked into .claude/skills, and still plans the migration', async () => {
		// The reported case: `.claude/skills/jevgrep` links to a skill a package manager installed.
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'translation-skill-')));
		try {
			const project = path.join(root, 'project');
			const installed = path.join(root, 'node_modules/jevgrep/skills/jevgrep');
			const native = '---\nname: jevgrep\ndescription: search\n---\nInstalled body.';
			await fs.mkdir(path.join(project, '.claude/skills'), { recursive: true });
			await fs.mkdir(installed, { recursive: true });
			await fs.writeFile(path.join(installed, 'SKILL.md'), native);
			await fs.symlink(installed, path.join(project, '.claude/skills/jevgrep'), 'dir');
			const linked = translationArtifact(
				'skill',
				path.join(project, '.claude/skills/jevgrep/SKILL.md'),
				'.claude/skills/jevgrep/SKILL.md',
				Buffer.from('---\nname: jevgrep\ndescription: changed\n---\nOther body.')
			);
			const plain = translationArtifact(
				'skill',
				'/source/SKILL.md',
				'.agents/skills/plain/SKILL.md',
				Buffer.from('---\nname: plain\n---\nPlain body.')
			);
			const plan = await planResourceProjections(
				[linked, plain],
				{
					provider: 'claude-code',
					version: '2.1.296',
					accountRoot: '/isolated/claude',
					projectRoot: project,
				},
				undefined,
				true
			);
			expect(plan.projections.map((p) => p.path)).toEqual([
				path.join(project, '.claude/skills/plain/SKILL.md'),
			]);
			expect(plan.limitations).toEqual([
				expect.objectContaining({
					code: 'resource-in-linked-folder',
					severity: 'info',
					artifactId: linked.id,
					message: expect.stringContaining('.claude/skills/jevgrep'),
				}),
			]);
			expect(await fs.readFile(path.join(installed, 'SKILL.md'), 'utf8')).toBe(native);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('still refuses a native resource that is itself a link out of the project', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-symlink-file-'));
		try {
			const project = path.join(root, 'project');
			const external = path.join(root, 'external.md');
			await fs.mkdir(path.join(project, '.claude/skills/test'), { recursive: true });
			await fs.writeFile(external, 'outside');
			await fs.symlink(external, path.join(project, '.claude/skills/test/SKILL.md'));
			await expect(
				planResourceProjections(
					[
						translationArtifact(
							'skill',
							'/source/SKILL.md',
							'.agents/skills/test/SKILL.md',
							Buffer.from('---\nname: test\n---\nBody.')
						),
					],
					{
						provider: 'claude-code',
						version: '2.1.296',
						accountRoot: '/isolated/claude',
						projectRoot: project,
					},
					undefined,
					true
				)
			).rejects.toThrow('symlink');
			expect(await fs.readFile(external, 'utf8')).toBe('outside');
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('accepts a target under a root not created yet, even beneath a linked parent', async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'translation-root-')));
		try {
			// macOS `/tmp` -> `/private/tmp` is this shape: the root's parent is a link.
			await fs.mkdir(path.join(root, 'real'));
			await fs.symlink(path.join(root, 'real'), path.join(root, 'alias'), 'dir');
			const missing = path.join(root, 'alias/not/created');
			await expect(
				assertTranslationTarget(path.join(missing, 'file.json'), missing)
			).resolves.toBeUndefined();
			const plain = path.join(root, 'real/also/not/created');
			await expect(
				assertTranslationTarget(path.join(plain, 'deeper/file.json'), plain)
			).resolves.toBeUndefined();
			// Once the root exists, a link inside it that leaves it is refused as before.
			await fs.mkdir(plain, { recursive: true });
			await fs.mkdir(path.join(root, 'outside'));
			await fs.symlink(path.join(root, 'outside'), path.join(plain, 'deeper'), 'dir');
			await expect(
				assertTranslationTarget(path.join(plain, 'deeper/file.json'), plain)
			).rejects.toThrow('symlink');
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it.each(['claude-code', 'codex'])(
		'delivers the selected knowledge on %s resume through the shared launch path',
		async (provider) => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-launch-'));
			try {
				vi.stubEnv('MAESTRO_USER_DATA', root);
				const directory = path.join(
					root,
					'provider-knowledge',
					translationHash('agent'),
					generateUUID()
				);
				await fs.mkdir(directory, { recursive: true });
				await fs.writeFile(
					path.join(directory, 'knowledge-index.md'),
					translationKnowledgePrompt(
						directory,
						[
							translationArtifact(
								'instruction',
								path.join(root, 'CLAUDE.md'),
								'CLAUDE.md',
								Buffer.from('Claude rules.')
							),
							translationArtifact(
								'instruction',
								path.join(root, 'AGENTS.md'),
								'AGENTS.md',
								Buffer.from('Codex rules.')
							),
							translationArtifact(
								'memory',
								'/source/MEMORY.md',
								'memory/MEMORY.md',
								Buffer.from('Fact.')
							),
						],
						root
					)
				);
				const result = buildAgentLaunchPlan({
					surface: 'cli',
					agent: { id: provider },
					command: provider,
					args: ['--resume', 'native'],
					cwd: root,
					prompt: 'Recall the earlier fact.',
					sessionCustomEnvVars: { [TRANSLATION_KNOWLEDGE_ENV_VAR]: directory },
					// Acceptance and desktop inherit the host data directory; library callers may supply it.
					...(provider === 'claude-code' && {
						translationKnowledgeRoot: path.join(root, 'provider-knowledge'),
					}),
				});
				expect(result.ok).toBe(true);
				if (!result.ok) throw new Error(result.error);
				if (provider === 'claude-code') {
					expect(result.plan.args).toContain('--settings');
					expect(result.plan.args).toContain('--add-dir');
					expect(result.plan.args).toContain(directory);
					expect(result.plan.args).toContain(
						JSON.stringify({ autoMemoryDirectory: path.join(directory, 'memory') })
					);
				} else expect(result.plan.args).not.toContain('--add-dir');
				expect(result.plan.args.join(' ')).toContain('# User Request');
				expect(result.plan.args.join(' ')).toContain(path.join(directory, 'memory/MEMORY.md'));
				expect(result.plan.args.join(' ')).toContain(
					`instruction: ${path.join(root, 'AGENTS.md')}`
				);
				expect(result.plan.args.join(' ')).toContain(
					`instruction: ${path.join(root, 'CLAUDE.md')}`
				);
				expect(() =>
					bindTranslationKnowledge('prompt', '/unmanaged', path.join(root, 'provider-knowledge'))
				).toThrow('Unsafe');
			} finally {
				vi.unstubAllEnvs();
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
});
