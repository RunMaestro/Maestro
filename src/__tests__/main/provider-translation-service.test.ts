// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveClaudeMemoryPath } from '../../shared/maestro-lib/translation/memory';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import * as zlib from 'node:zlib';
import { createMockSession } from '../helpers/mockSession';
import { createMockAITab } from '../helpers/mockTab';
import { canCreateFileSymlink } from '../helpers/symlink';
import {
	encodeGrokCwdDirname,
	extractNativeConversation,
} from '../../shared/maestro-lib/translation/native-records';
import { execFileNoThrow } from '../../main/utils/execFile';
import { supportsZstdTranscripts } from '../../main/utils/jsonl-stream';
import { execGitReadOnly } from '../../main/utils/remote-git';
import { encodeClaudeProjectPath } from '../../shared/pathUtils';
import { translationArtifact } from '../../shared/maestro-lib/translation/identity';
import { getHistoryManager } from '../../main/history-manager';
import {
	ProviderTranslationService,
	type ProviderTranslationDependencies,
} from '../../main/provider-translation-service';
import {
	TranslationArchive,
	type TranslationJournal,
} from '../../shared/maestro-lib/translation/archive';
import { openCodexTranslationConnection } from '../../shared/maestro-lib/codex/connection';
import { applyTranslation } from '../../shared/maestro-lib/translation/transaction';
import { TRANSLATION_PROVIDER_VERSIONS } from '../../shared/maestro-lib/translation/support';
import { TranslationSourceBusyError } from '../../shared/maestro-lib/translation/types';
import { CodexSessionStorage } from '../../main/storage/codex-session-storage';

vi.mock('node:fs/promises', async (importOriginal) => ({
	...(await importOriginal<typeof import('node:fs/promises')>()),
}));
vi.mock('electron', () => ({ app: { getPath: () => '/isolated/private' } }));
vi.mock('../../main/ipc/handlers/persistence', () => ({ broadcastSessionLifecycle: vi.fn() }));
vi.mock('../../main/history-manager', () => ({ getHistoryManager: vi.fn() }));
vi.mock('../../main/agents/capability-snapshot', () => ({ capabilitySnapshots: { get: vi.fn() } }));
vi.mock('../../main/storage/codex-session-storage', () => ({ CodexSessionStorage: vi.fn() }));
vi.mock('../../main/utils/remote-git', () => ({ execGitReadOnly: vi.fn() }));
vi.mock('../../main/utils/execFile', () => ({ execFileNoThrow: vi.fn() }));
vi.mock('../../shared/maestro-lib/codex/connection', () => ({
	openCodexTranslationConnection: vi.fn(),
}));
vi.mock('../../shared/maestro-lib/translation/transaction', () => ({
	applyTranslation: vi.fn(),
	recoverTranslation: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

describe('provider translation read scope', () => {
	/** A Claude profile whose `projects` folder is a link to a shared one. */
	async function sharedProjectsProfile(root: string) {
		const accountRoot = path.join(root, 'profile');
		const projectRoot = path.join(root, 'project');
		const shared = path.join(root, 'shared-projects');
		await fs.mkdir(accountRoot);
		await fs.mkdir(projectRoot);
		await fs.mkdir(shared);
		await fs.symlink(shared, path.join(accountRoot, 'projects'), 'junction');
		vi.mocked(execFileNoThrow).mockResolvedValue({ exitCode: 0, stdout: '2.1.302', stderr: '' });
		vi.mocked(execGitReadOnly).mockResolvedValue({ exitCode: 1, stdout: '', stderr: '' });
		const session = createMockSession({
			cwd: projectRoot,
			projectRoot,
			customEnvVars: { CLAUDE_CONFIG_DIR: accountRoot },
		});
		const service = new ProviderTranslationService({
			sessionsStore: { get: vi.fn(() => [session]) },
			settingsStore: { get: vi.fn(() => ({})) },
			agentConfigsStore: { get: vi.fn(() => ({})) },
			getAgentDetector: () => ({ getAgent: async () => ({ path: '/mock/claude' }) }),
			getProcessManager: () => ({ get: () => undefined }),
		} as unknown as ProviderTranslationDependencies);
		const identity = await service['identity'](session, 'claude-code', true);
		const directory = path.join(shared, encodeClaudeProjectPath(identity.projectRoot));
		await fs.mkdir(directory);
		const file = path.join(directory, 'native.jsonl');
		return { accountRoot, shared, session, service, identity, file };
	}

	it('pins a profile shared projects directory and refuses it once retargeted', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-profile-link-'));
		try {
			const { accountRoot, shared, session, service, identity, file } =
				await sharedProjectsProfile(root);
			expect(identity.accountRoot).toBe(await fs.realpath(accountRoot));
			expect(identity.nativeSessionRoot).toBe(await fs.realpath(shared));
			await fs.writeFile(
				file,
				JSON.stringify({
					type: 'user',
					uuid: 'one',
					message: { role: 'user', content: 'selected marker' },
				})
			);
			expect(
				(await (service as any).conversation(identity, 'tab', 'native')).records[0].blocks[0].text
			).toBe('selected marker');
			const journal = {
				plan: {
					agentId: session.id,
					source: identity,
					destination: { ...identity, provider: 'codex' },
				},
			} as unknown as TranslationJournal;
			await fs.unlink(path.join(accountRoot, 'projects'));
			const retargeted = path.join(root, 'different-projects');
			await fs.mkdir(retargeted);
			await fs.symlink(retargeted, path.join(accountRoot, 'projects'), 'junction');
			await expect((service as any).host(journal).assertSourceUnchanged(journal)).rejects.toThrow(
				'Source account, project root or provider version changed'
			);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it.skipIf(!canCreateFileSymlink)(
		'refuses a transcript link that escapes a profile shared projects directory',
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-profile-escape-'));
			try {
				const { service, identity, file } = await sharedProjectsProfile(root);
				await fs.writeFile(path.join(root, 'unselected.jsonl'), 'outside');
				await fs.symlink(path.join(root, 'unselected.jsonl'), file);
				await expect(service['conversation'](identity, 'tab', 'native')).rejects.toThrow(
					'escapes its selected root'
				);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it('reports a Codex session whose rollout file is gone as a limitation, not a thrown error (#2406)', async () => {
		const findSessionFile = vi.fn(async () => null);
		vi.mocked(CodexSessionStorage).mockImplementation(function () {
			return { findSessionFile } as unknown as CodexSessionStorage;
		});
		const service = new ProviderTranslationService({} as ProviderTranslationDependencies);
		const identity = {
			provider: 'codex' as const,
			version: '0.0.0',
			accountRoot: '/isolated/codex',
			projectRoot: '/isolated/project',
		};
		const conversation = await (service as any).conversation(identity, 'tab', 'gone-session');
		expect(findSessionFile).toHaveBeenCalledWith('gone-session', '/isolated/codex', undefined, {
			dirs: 0,
			files: 0,
		});
		expect(conversation).toMatchObject({
			tabId: 'tab',
			nativeSessionId: 'gone-session',
			records: [],
			artifacts: [],
		});
		expect(conversation.limitations).toEqual([
			expect.objectContaining({
				code: 'native-session-missing',
				severity: 'warning',
				tabId: 'tab',
			}),
		]);
	});
	it.skipIf(!supportsZstdTranscripts())(
		'translates the records of a rollout Codex compressed, not its zstd bytes',
		async () => {
			const root = await fs.realpath(
				await fs.mkdtemp(path.join(os.tmpdir(), 'translation-codex-zst-'))
			);
			try {
				const file = path.join(root, 'rollout-packed-session.jsonl.zst');
				const jsonl = [
					{ type: 'session_meta', payload: { id: 'packed-session', cwd: '/isolated/project' } },
					{
						type: 'response_item',
						payload: {
							type: 'message',
							role: 'user',
							content: [{ type: 'input_text', text: 'carried across' }],
						},
					},
				]
					.map((row) => JSON.stringify(row))
					.join('\n');
				await fs.writeFile(file, zlib.zstdCompressSync(Buffer.from(jsonl)));
				vi.mocked(CodexSessionStorage).mockImplementation(function () {
					return { findSessionFile: vi.fn(async () => file) } as unknown as CodexSessionStorage;
				});
				const service = new ProviderTranslationService({} as ProviderTranslationDependencies);
				const conversation = await (service as any).conversation(
					{
						provider: 'codex' as const,
						version: '0.0.0',
						accountRoot: root,
						projectRoot: '/isolated/project',
					},
					'tab',
					'packed-session'
				);
				expect(conversation.limitations.map((l: { code: string }) => l.code)).not.toContain(
					'malformed-native-record'
				);
				expect(JSON.stringify(conversation.records)).toContain('carried across');
				expect(conversation.artifacts[0].sourcePath).toBe(file);
				expect(Buffer.from(conversation.artifacts[0].bytesBase64, 'base64').toString()).toBe(jsonl);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it('refuses a Codex lookup that could not read every session folder, never calling it missing (#2406)', async () => {
		const findSessionFile = vi.fn(
			async (_id: string, _root: string, _ssh: unknown, unreadable: { dirs: number }) => {
				unreadable.dirs++;
				return null;
			}
		);
		vi.mocked(CodexSessionStorage).mockImplementation(function () {
			return { findSessionFile } as unknown as CodexSessionStorage;
		});
		const service = new ProviderTranslationService({} as ProviderTranslationDependencies);
		const identity = {
			provider: 'codex' as const,
			version: '0.0.0',
			accountRoot: '/isolated/codex',
			projectRoot: '/isolated/project',
		};
		await expect((service as any).conversation(identity, 'tab', 'hidden-session')).rejects.toThrow(
			'could not be fully read'
		);
	});
	it('reports a Grok session whose folder is gone as a limitation, not a thrown error (#2406)', async () => {
		const root = await fs.realpath(
			await fs.mkdtemp(path.join(os.tmpdir(), 'translation-grok-gone-'))
		);
		try {
			const accountRoot = path.join(root, 'grok');
			const projectRoot = path.join(root, 'project');
			await fs.mkdir(path.join(accountRoot, 'sessions'), { recursive: true });
			await fs.mkdir(projectRoot);
			const service = new ProviderTranslationService({} as ProviderTranslationDependencies);
			const identity = {
				provider: 'grok' as const,
				version: TRANSLATION_PROVIDER_VERSIONS.grok.testedVersions[0],
				accountRoot,
				projectRoot,
			};
			const conversation = await (service as any).conversation(identity, 'tab', 'gone-session');
			expect(conversation.records).toEqual([]);
			expect(conversation.limitations).toEqual([
				expect.objectContaining({ code: 'native-session-missing', severity: 'warning' }),
			]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('refuses a Grok session folder that is a symlink, never calling it missing (#2406)', async () => {
		const root = await fs.realpath(
			await fs.mkdtemp(path.join(os.tmpdir(), 'translation-grok-link-'))
		);
		try {
			const accountRoot = path.join(root, 'grok');
			const projectRoot = path.join(root, 'project');
			const projectFolder = path.join(accountRoot, 'sessions', encodeGrokCwdDirname(projectRoot)!);
			const elsewhere = path.join(accountRoot, 'sessions', 'elsewhere');
			await fs.mkdir(projectFolder, { recursive: true });
			await fs.mkdir(elsewhere);
			await fs.mkdir(projectRoot);
			await fs.symlink(elsewhere, path.join(projectFolder, 'linked-session'), 'junction');
			const service = new ProviderTranslationService({} as ProviderTranslationDependencies);
			const identity = {
				provider: 'grok' as const,
				version: TRANSLATION_PROVIDER_VERSIONS.grok.testedVersions[0],
				accountRoot,
				projectRoot,
			};
			await expect(
				(service as any).conversation(identity, 'tab', 'linked-session')
			).rejects.toThrow('not a plain directory');
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('refuses a Grok project whose folder name is too long to look up, never calling it missing (#2406)', async () => {
		const root = await fs.realpath(
			await fs.mkdtemp(path.join(os.tmpdir(), 'translation-grok-long-'))
		);
		try {
			const accountRoot = path.join(root, 'grok');
			// Each segment is a legal name, but encoded as one Grok folder it passes 255 bytes.
			const projectRoot = path.join(root, 'p'.repeat(100), 'q'.repeat(100), 'r'.repeat(100));
			await fs.mkdir(path.join(accountRoot, 'sessions'), { recursive: true });
			expect(encodeGrokCwdDirname(projectRoot)).toBeNull();
			const service = new ProviderTranslationService({} as ProviderTranslationDependencies);
			const identity = {
				provider: 'grok' as const,
				version: TRANSLATION_PROVIDER_VERSIONS.grok.testedVersions[0],
				accountRoot,
				projectRoot,
			};
			await expect((service as any).conversation(identity, 'tab', 'any-session')).rejects.toThrow(
				'no supported session folder layout'
			);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it.each([false, true])(
		'counts projected context rather than archived diagnostics (oversized=%s)',
		async (oversized) => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-capacity-'));
			try {
				const source = {
					provider: 'claude-code' as const,
					version: '2.1.302',
					accountRoot: root,
					projectRoot: root,
				};
				const session = createMockSession({
					id: 'agent',
					toolType: 'claude-code',
					cwd: root,
					projectRoot: root,
					aiTabs: [createMockAITab({ id: 'tab', agentSessionId: 'native' })],
				});
				const conversation = extractNativeConversation(
					source,
					'tab',
					'native',
					Buffer.from(
						[
							{ type: 'api-request-blob', message: 'x'.repeat(1_000_000) },
							{
								type: 'user',
								uuid: 'one',
								message: {
									role: 'user',
									content: oversized ? 'x'.repeat(1_000_000) : 'small conversation',
								},
							},
						]
							.map((row) => JSON.stringify(row))
							.join('\n')
					)
				);
				vi.spyOn(TranslationArchive.prototype, 'checkpoint').mockResolvedValue(undefined);
				vi.mocked(getHistoryManager).mockReturnValue({ getEntries: vi.fn(async () => []) } as any);
				const service = new ProviderTranslationService({
					sessionsStore: { get: vi.fn(() => [session]) },
					getProcessManager: () => ({ get: () => undefined }),
				} as unknown as ProviderTranslationDependencies);
				vi.spyOn(service as any, 'identity').mockImplementation(
					async (_session: unknown, provider: unknown) => ({
						...source,
						provider,
						version: provider === 'codex' ? '0.163.0' : source.version,
					})
				);
				vi.spyOn(service as any, 'conversation').mockResolvedValue(conversation);
				const journal = await (service as any).prepare({
					agentId: 'agent',
					destination: 'codex',
					action: 'plan',
				});
				expect(
					journal.plan.limitations.some(
						(item: { code: string }) => item.code === 'context-capacity'
					)
				).toBe(oversized);
				expect(journal.plan.status).toBe(oversized ? 'blocked' : 'ready');
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it.for(['file', 'parent'] as const)(
		'refuses a native source %s link outside the selected account before reading its bytes',
		async (link, context) => {
			context.skip(link === 'file' && !canCreateFileSymlink, 'needs a file symlink');
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-source-scope-'));
			try {
				const accountRoot = path.join(root, 'account');
				const projectRoot = path.join(root, 'project');
				const directory = path.join(accountRoot, 'projects', encodeClaudeProjectPath(projectRoot));
				const external = path.join(root, 'unselected');
				await fs.mkdir(path.dirname(directory), { recursive: true });
				await fs.mkdir(external);
				await fs.writeFile(path.join(external, 'native.jsonl'), 'unselected private transcript');
				if (link === 'parent') await fs.symlink(external, directory, 'junction');
				else {
					await fs.mkdir(directory);
					await fs.symlink(
						path.join(external, 'native.jsonl'),
						path.join(directory, 'native.jsonl')
					);
				}
				const read = vi.spyOn(fs, 'readFile');
				const service = new ProviderTranslationService({} as ProviderTranslationDependencies);
				await expect(
					(service as any).conversation(
						{ provider: 'claude-code', version: '2.1.296', accountRoot, projectRoot },
						'tab',
						'native'
					)
				).rejects.toThrow('escapes its selected root');
				expect(read).not.toHaveBeenCalled();
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it.skipIf(!canCreateFileSymlink)(
		'rejects a source transcript link retargeted after preflight even when its bytes match',
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-source-retarget-'));
			try {
				const source = {
					provider: 'claude-code',
					version: '2.1.296',
					accountRoot: path.join(root, 'account'),
					projectRoot: path.join(root, 'project'),
				};
				const file = path.join(source.accountRoot, 'native.jsonl');
				await fs.mkdir(path.dirname(file), { recursive: true });
				const bytes = Buffer.from('synthetic native transcript');
				await fs.writeFile(file, bytes);
				const journal = {
					plan: { agentId: 'agent', source, destination: { ...source, provider: 'codex' } },
					resources: [],
					conversations: [
						{ artifacts: [translationArtifact('transcript', file, 'native.jsonl', bytes)] },
					],
				} as unknown as TranslationJournal;
				const service = new ProviderTranslationService({
					sessionsStore: { get: vi.fn(() => [createMockSession({ id: 'agent' })]) },
					getProcessManager: () => ({ get: () => undefined }),
				} as unknown as ProviderTranslationDependencies);
				vi.spyOn(service as any, 'identity').mockImplementation(
					async (_session: unknown, provider: unknown) => ({ ...source, provider })
				);
				const host = (service as any).host(journal);
				await host.assertSourceUnchanged(journal);
				const external = path.join(root, 'unselected.jsonl');
				await fs.writeFile(external, bytes);
				await fs.unlink(file);
				await fs.symlink(external, file);
				await expect(host.assertSourceUnchanged(journal)).rejects.toThrow(
					'escapes its selected root'
				);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it.skipIf(!canCreateFileSymlink)(
		'refuses to read back a projected resource through a link outside the project',
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-knowledge-scope-'));
			try {
				const source = {
					provider: 'codex',
					version: '0.162.1',
					accountRoot: path.join(root, 'account'),
					projectRoot: path.join(root, 'project'),
				};
				const file = path.join(source.projectRoot, '.claude/skills/topic/SKILL.md');
				await fs.mkdir(path.dirname(file), { recursive: true });
				const bytes = Buffer.from('selected project skill');
				await fs.writeFile(file, bytes);
				const base = translationArtifact('skill', file, '.claude/skills/topic/SKILL.md', bytes);
				const external = path.join(root, 'unselected.md');
				await fs.writeFile(external, 'unselected account knowledge');
				const ownedPath = path.join(source.projectRoot, 'native-topic.md');
				await fs.symlink(external, ownedPath);
				vi.spyOn(TranslationArchive.prototype, 'checkpoint').mockResolvedValue({
					observed: {},
					lineage: {},
					conversations: [],
					resources: [base],
					resourceBases: {},
					providerRoots: {},
					ownedResources: {
						[ownedPath]: {
							sha256: base.sha256,
							resourceKey: base.relativePath,
							format: 'markdown',
						},
					},
				});
				const session = createMockSession({ id: 'agent', toolType: 'codex' });
				const service = new ProviderTranslationService({
					sessionsStore: { get: vi.fn(() => [session]) },
					getProcessManager: () => ({ get: () => undefined }),
				} as unknown as ProviderTranslationDependencies);
				vi.spyOn(service as any, 'identity').mockImplementation(
					async (_session: unknown, provider: unknown) => ({
						...source,
						provider,
						version: provider === 'codex' ? '0.162.1' : '2.1.296',
					})
				);
				vi.mocked(getHistoryManager).mockReturnValue({ getEntries: vi.fn(async () => []) } as any);
				await expect(
					(service as any).prepare({
						agentId: 'agent',
						destination: 'claude-code',
						action: 'plan',
					})
				).rejects.toThrow('escapes its selected root');
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it('keeps project resource limitations in the return-trip preflight', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-return-limitations-'));
		try {
			const source = {
				provider: 'codex',
				version: '0.162.1',
				accountRoot: path.join(root, 'account'),
				projectRoot: path.join(root, 'project'),
			};
			const agents = path.join(source.projectRoot, '.codex/agents');
			await fs.mkdir(agents, { recursive: true });
			await fs.writeFile(path.join(agents, 'reviewer.toml'), 'name = "reviewer"');
			vi.spyOn(TranslationArchive.prototype, 'checkpoint').mockResolvedValue({
				observed: {},
				lineage: {},
				conversations: [],
				resources: [],
				resourceBases: {},
				providerRoots: {},
			});
			vi.mocked(getHistoryManager).mockReturnValue({ getEntries: vi.fn(async () => []) } as any);
			const session = createMockSession({ id: 'agent', toolType: 'codex' });
			const service = new ProviderTranslationService({
				sessionsStore: { get: vi.fn(() => [session]) },
				getProcessManager: () => ({ get: () => undefined }),
			} as unknown as ProviderTranslationDependencies);
			vi.spyOn(service as any, 'identity').mockImplementation(
				async (_session: unknown, provider: unknown) => ({
					...source,
					provider,
					version: provider === 'codex' ? '0.162.1' : '2.1.296',
				})
			);
			const journal = await (service as any).prepare({
				agentId: 'agent',
				destination: 'claude-code',
				action: 'plan',
			});
			expect(journal.plan.status).toBe('blocked');
			expect(journal.plan.limitations).toContainEqual(
				expect.objectContaining({ code: 'missing-subagent-instructions', severity: 'block' })
			);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

describe('provider translation operation ownership', () => {
	it.each(['ready', 'deferred'] as const)(
		'retains a saved %s preflight operation ID when applying the refreshed plan',
		async (status) => {
			const session = createMockSession({ id: 'agent', toolType: 'codex' });
			const previous = {
				plan: {
					id: 'reviewed',
					agentId: 'agent',
					fingerprint: 'unchanged',
					status,
					destination: { provider: 'claude-code' },
				},
				state: 'planned',
				mappings: [],
				resourceWrites: [],
			} as unknown as TranslationJournal;
			const refreshed = {
				...previous,
				plan: { ...previous.plan, id: 'fresh', status: 'ready' as const },
			};
			vi.spyOn(TranslationArchive.prototype, 'read').mockResolvedValue(previous);
			vi.mocked(applyTranslation).mockReset().mockResolvedValue({
				success: false,
				state: 'failed',
				plan: refreshed.plan,
				mappings: [],
			});
			const service = new ProviderTranslationService({
				sessionsStore: { get: vi.fn(() => [session]) },
			} as unknown as ProviderTranslationDependencies);
			vi.spyOn(service as any, 'prepare').mockResolvedValue(refreshed);
			const report = await service.run({
				agentId: 'agent',
				destination: 'claude-code',
				action: 'apply',
				planId: 'reviewed',
			});
			expect(report.plan?.id).toBe('reviewed');
			expect(vi.mocked(applyTranslation).mock.calls[0][2].plan.id).toBe('reviewed');
		}
	);
	it.each(['current', 'historical', 'different-destination', 'current-unsettled'] as const)(
		'handles a %s committed apply retry without native staging',
		async (variant) => {
			const session = createMockSession({
				id: 'agent',
				toolType: 'codex',
				providerMigration: {
					operationId: variant === 'historical' ? 'later' : 'reviewed',
					destination: 'codex',
					state: variant === 'current-unsettled' ? 'recovery-required' : 'committed',
					verification: 'unverified',
				},
			});
			const journal = {
				plan: { id: 'reviewed', agentId: 'agent', destination: { provider: 'codex' } },
				state: 'committed',
			} as unknown as TranslationJournal;
			journal.result = { success: true, state: 'committed', plan: journal.plan, mappings: [] };
			vi.spyOn(TranslationArchive.prototype, 'read').mockResolvedValue(journal);
			vi.mocked(applyTranslation).mockReset();
			vi.mocked(openCodexTranslationConnection).mockReset();
			const service = new ProviderTranslationService({
				sessionsStore: { get: vi.fn(() => [session]) },
			} as unknown as ProviderTranslationDependencies);
			const prepare = vi.spyOn(service as any, 'prepare');
			const report = await service.run({
				agentId: 'agent',
				destination: variant === 'different-destination' ? 'claude-code' : 'codex',
				action: 'apply',
				planId: 'reviewed',
			});
			expect(report.success).toBe(variant === 'current');
			if (variant === 'current') expect(report.result).toBe(journal.result);
			expect(prepare).not.toHaveBeenCalled();
			expect(applyTranslation).not.toHaveBeenCalled();
			expect(openCodexTranslationConnection).not.toHaveBeenCalled();
		}
	);
	it.each(['failed', 'mapping-intent', 'write-intent', 'rolled-back'] as const)(
		'refuses saved %s evidence even when no active migration is persisted',
		async (variant) => {
			const session = createMockSession({ id: 'agent' });
			const journal = {
				plan: { id: 'reviewed', agentId: 'agent', destination: { provider: 'codex' } },
				state: variant === 'failed' || variant === 'rolled-back' ? variant : 'planned',
				mappings: variant === 'mapping-intent' ? [{ tabId: 'tab' }] : [],
				resourceWrites: variant === 'write-intent' ? [{ created: false }] : [],
			} as unknown as TranslationJournal;
			vi.spyOn(TranslationArchive.prototype, 'read').mockResolvedValue(journal);
			vi.mocked(applyTranslation).mockReset();
			vi.mocked(openCodexTranslationConnection).mockReset();
			const service = new ProviderTranslationService({
				sessionsStore: { get: vi.fn(() => [session]) },
			} as unknown as ProviderTranslationDependencies);
			const prepare = vi.spyOn(service as any, 'prepare');
			const report = await service.run({
				agentId: 'agent',
				destination: 'codex',
				action: 'apply',
				planId: 'reviewed',
			});
			expect(report.success).toBe(false);
			expect(report.error).toContain('staging is not replayed');
			expect(prepare).not.toHaveBeenCalled();
			expect(applyTranslation).not.toHaveBeenCalled();
			expect(openCodexTranslationConnection).not.toHaveBeenCalled();
		}
	);
	it.each([
		{ name: 'accepted warnings', status: 'ready', warnings: true, accept: true, opens: true },
		{ name: 'complete plan', status: 'ready', warnings: false, accept: undefined, opens: true },
		{ name: 'unaccepted warnings', status: 'ready', warnings: true, accept: false, opens: false },
		{ name: 'deferred source', status: 'deferred', warnings: true, accept: true, opens: false },
		{ name: 'blocked preflight', status: 'blocked', warnings: true, accept: true, opens: false },
		{ name: 'unchanged provider', status: 'noop', warnings: false, accept: true, opens: false },
	])('gates the selected-account destination import channel for $name', async (scenario) => {
		const session = createMockSession({
			id: 'agent',
			customEnvVars: { OPENAI_API_KEY: 'synthetic-source-key' },
		});
		const journal = {
			plan: {
				id: 'operation',
				agentId: 'agent',
				status: scenario.status,
				limitations: scenario.warnings
					? [
							{
								code: 'synthetic-limit',
								severity: scenario.status === 'blocked' ? 'block' : 'warning',
								message: 'Synthetic limitation',
							},
						]
					: [],
				verification: scenario.warnings ? 'unverified' : 'verified',
				destination: {
					provider: 'codex',
					accountRoot: '/isolated/selected-account',
					projectRoot: '/isolated/project',
				},
			},
		} as unknown as TranslationJournal;
		const close = vi.fn();
		const connection = {
			request: vi.fn(),
			onNotification: vi.fn(),
			close,
		};
		vi.mocked(openCodexTranslationConnection).mockReset().mockResolvedValue(connection);
		vi.mocked(applyTranslation).mockReset().mockResolvedValue({
			success: false,
			state: 'failed',
			plan: journal.plan,
			mappings: [],
			error: 'Synthetic staging failure',
		});
		const service = new ProviderTranslationService({
			sessionsStore: { get: vi.fn(() => [session]) },
			settingsStore: { get: vi.fn(() => ({ TRANSLATION_GLOBAL: 'synthetic-global' })) },
			agentConfigsStore: {
				get: vi.fn(() => ({
					codex: {
						customEnvVars: {
							OPENAI_API_KEY: 'synthetic-destination-key',
							CODEX_HOME: '/isolated/configured-account',
						},
					},
				})),
			},
			getAgentDetector: () => ({
				getAgent: vi.fn(async () => ({
					path: '/isolated/bin/codex',
					defaultEnvVars: { TRANSLATION_DEFAULT: 'synthetic-default' },
				})),
			}),
		} as unknown as ProviderTranslationDependencies);
		vi.spyOn(service as any, 'prepare').mockResolvedValue(journal);
		await service.run({
			agentId: 'agent',
			destination: 'codex',
			action: 'apply',
			acceptLimitations: scenario.accept,
		});
		expect(applyTranslation).toHaveBeenCalledWith(
			expect.any(TranslationArchive),
			expect.anything(),
			journal,
			expect.anything(),
			scenario.accept
		);
		expect(vi.mocked(applyTranslation).mock.calls[0][3].codex).toBe(
			scenario.opens ? connection : undefined
		);
		if (!scenario.opens) {
			expect(openCodexTranslationConnection).not.toHaveBeenCalled();
			expect(close).not.toHaveBeenCalled();
			return;
		}
		expect(openCodexTranslationConnection).toHaveBeenCalledWith({
			binary: '/isolated/bin/codex',
			cwd: '/isolated/project',
			env: expect.objectContaining({
				CODEX_HOME: '/isolated/selected-account',
				OPENAI_API_KEY: 'synthetic-destination-key',
				TRANSLATION_GLOBAL: 'synthetic-global',
				TRANSLATION_DEFAULT: 'synthetic-default',
			}),
		});
		expect(close).toHaveBeenCalledOnce();
	});
	it.each(['staging', 'staged', 'committing', 'recovery-required', 'failed'] as const)(
		'requires recovery of a %s operation before replanning or applying',
		async (state) => {
			const session = createMockSession({
				id: 'agent',
				providerMigration: {
					operationId: 'original',
					destination: 'codex',
					state,
					verification: 'unverified',
				},
			});
			const getAgentDetector = vi.fn();
			const service = new ProviderTranslationService({
				sessionsStore: { get: vi.fn(() => [session]), set: vi.fn() },
				getAgentDetector,
			} as unknown as ProviderTranslationDependencies);
			for (const action of ['plan', 'apply'] as const) {
				expect(
					await service.run({
						agentId: 'agent',
						destination: 'codex',
						action,
						acceptLimitations: true,
					})
				).toEqual({
					success: false,
					error:
						'The previous provider migration requires recovery or rollback before another plan or apply.',
				});
			}
			expect(getAgentDetector).not.toHaveBeenCalled();
		}
	);
	it.each(['recover', 'rollback'] as const)(
		'refuses %s of a historical operation without replacing the current migration',
		async (action) => {
			const session = createMockSession({
				id: 'agent',
				providerMigration: {
					operationId: 'current',
					destination: 'codex',
					state: 'staging',
					verification: 'unverified',
				},
			});
			const read = vi.spyOn(TranslationArchive.prototype, 'read');
			const set = vi.fn();
			const service = new ProviderTranslationService({
				sessionsStore: { get: vi.fn(() => [session]), set },
			} as unknown as ProviderTranslationDependencies);
			expect(
				await service.run({ agentId: 'agent', destination: 'codex', action, planId: 'older' })
			).toEqual({
				success: false,
				error:
					'Only the current provider migration can be recovered or rolled back. Inspect historical operations with status.',
			});
			expect(read).not.toHaveBeenCalled();
			expect(set).not.toHaveBeenCalled();
		}
	);
	it('reports the persisted operation rather than a later dry-run journal', async () => {
		const session = createMockSession({
			id: 'agent',
			providerMigration: {
				operationId: 'original',
				destination: 'codex',
				state: 'recovery-required',
				verification: 'unverified',
			},
		});
		const journal = {
			plan: { id: 'original' },
			state: 'recovery-required',
			mappings: [],
		} as unknown as TranslationJournal;
		const read = vi.spyOn(TranslationArchive.prototype, 'read').mockResolvedValue(journal);
		const latest = vi
			.spyOn(TranslationArchive.prototype, 'lastOperation')
			.mockResolvedValue('dry-run');
		const service = new ProviderTranslationService({
			sessionsStore: { get: vi.fn(() => [session]) },
		} as unknown as ProviderTranslationDependencies);
		expect(
			(await service.run({ agentId: 'agent', destination: 'codex', action: 'status' })).plan?.id
		).toBe('original');
		expect(read).toHaveBeenCalledWith('agent', 'original');
		expect(latest).not.toHaveBeenCalled();
		await service.run({
			agentId: 'agent',
			destination: 'codex',
			action: 'status',
			planId: 'explicit',
		});
		expect(read).toHaveBeenLastCalledWith('agent', 'explicit');
	});
});

// Grok host seams: the stored agent the transaction commits into, with
// synthetic accounts only. Deterministic tests, not native qualification.
describe('provider translation Grok host', () => {
	const grokVersion = TRANSLATION_PROVIDER_VERSIONS.grok.testedVersions[0];
	function grokAgent() {
		const tabs = ['one', 'two'].map((id) =>
			createMockAITab({
				id,
				agentSessionId: `claude-${id}`,
				inputValue: `draft ${id}`,
				providerSessions: {
					grok: { agentSessionId: `parked-grok-${id}`, customModel: `parked-model-${id}` },
				},
			} as any)
		);
		let stored = [
			createMockSession({
				id: 'agent',
				toolType: 'claude-code',
				activeTabId: 'one',
				aiTabs: tabs,
				executionQueue: [{ id: 'queued', type: 'message', text: 'queued prompt' } as any],
				customEnvVars: { CLAUDE_CONFIG_DIR: '/isolated/claude-source' },
			}),
		];
		const sessionsStore = {
			get: vi.fn(() => stored),
			set: vi.fn((_key: string, next: typeof stored) => {
				stored = next;
			}),
		};
		const journal = {
			plan: {
				id: 'operation',
				agentId: 'agent',
				source: {
					provider: 'claude-code',
					accountRoot: '/isolated/claude-source',
					projectRoot: '/isolated/project',
				},
				destination: {
					provider: 'grok',
					version: grokVersion,
					accountRoot: '/isolated/grok-selected',
					nativeSessionRoot: '/isolated/grok-selected/sessions',
					projectRoot: '/isolated/project',
				},
			},
			resources: [],
			mappings: tabs.map((tab) => ({
				tabId: tab.id,
				sourceSessionId: tab.agentSessionId,
				destinationSessionId: `grok-${tab.id}`,
				artifacts: [],
				lineage: {},
			})),
		} as unknown as TranslationJournal;
		return { sessionsStore, journal, stored: () => stored[0] };
	}

	it('commits every tab into the selected Grok account without carrying another credential', async () => {
		const { sessionsStore, journal, stored } = grokAgent();
		const service = new ProviderTranslationService({
			sessionsStore,
			agentConfigsStore: {
				get: vi.fn(() => ({
					grok: {
						model: 'configured-model',
						customEnvVars: {
							GROK_AUTH: 'SYNTHETIC-INLINE-CREDENTIAL',
							GROK_HOME: '/isolated/grok-configured',
							GROK_LOG: 'synthetic',
						},
					},
				})),
			},
		} as unknown as ProviderTranslationDependencies);
		const host = (service as any).host(journal);
		// Each tab's staged session names that tab's parked Grok model, never the source model.
		expect(host.destinationModel('one')).toBe('parked-model-one');
		expect(host.destinationModel('two')).toBe('parked-model-two');
		await host.commit(journal);
		const agent = stored();
		expect(agent.toolType).toBe('grok');
		expect(agent.customEnvVars).toEqual({
			GROK_HOME: '/isolated/grok-selected',
			GROK_LOG: 'synthetic',
		});
		// The Claude account it left is parked, so a move back returns to it.
		expect(agent.providerOverrides).toEqual({
			'claude-code': { customEnvVars: { CLAUDE_CONFIG_DIR: '/isolated/claude-source' } },
		});
		expect(agent.providerMigration).toMatchObject({
			operationId: 'operation',
			state: 'committing',
		});
		expect(
			agent.aiTabs.map((tab: any) => [
				tab.id,
				tab.agentSessionId,
				tab.inputValue,
				tab.providerSessions?.['claude-code']?.agentSessionId,
			])
		).toEqual([
			['one', 'grok-one', 'draft one', 'claude-one'],
			['two', 'grok-two', 'draft two', 'claude-two'],
		]);
		expect(agent.activeTabId).toBe('one');
		expect(agent.executionQueue).toEqual([
			expect.objectContaining({ id: 'queued', text: 'queued prompt' }),
		]);
		expect(agent.providerTranslationQueuedOrigins).toEqual({ queued: 'claude-code' });
		expect(await host.isCommitted('operation')).toBe(true);
		expect(await host.isCommitted('another-operation')).toBe(false);
	});

	it('defers a busy agent before reading any Grok tab and refuses a staging pass while a tab runs', async () => {
		const root = await fs.realpath(
			await fs.mkdtemp(path.join(os.tmpdir(), 'translation-grok-busy-'))
		);
		try {
			const { sessionsStore, journal } = grokAgent();
			const projectRoot = path.join(root, 'project');
			await fs.mkdir(projectRoot);
			const running = new Set(['agent-ai-two']);
			const service = new ProviderTranslationService({
				sessionsStore,
				agentConfigsStore: { get: vi.fn(() => ({})) },
				getProcessManager: () => ({ get: (id: string) => (running.has(id) ? {} : undefined) }),
			} as unknown as ProviderTranslationDependencies);
			vi.spyOn(service as any, 'identity').mockImplementation(
				async (_session: unknown, provider: unknown) => ({
					provider,
					version: provider === 'grok' ? grokVersion : '2.1.296',
					accountRoot: path.join(root, String(provider)),
					projectRoot,
				})
			);
			const conversation = vi.spyOn(service as any, 'conversation');
			const prepared = await (service as any).prepare({
				agentId: 'agent',
				destination: 'grok',
				action: 'plan',
			});
			expect(prepared.plan.status).toBe('deferred');
			expect(conversation).not.toHaveBeenCalled();
			expect(prepared.conversations.map((c: any) => [c.tabId, c.records.length])).toEqual([
				['one', 0],
				['two', 0],
			]);
			// The same rule holds at every staging step: a tab that starts a turn stops the pass.
			await expect((service as any).host(journal).assertSourceUnchanged(journal)).rejects.toThrow(
				TranslationSourceBusyError
			);
			expect(sessionsStore.set).not.toHaveBeenCalled();
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

// Grok carry-over boundary: the one plan UI and CLI both reach, through
// the real prepare() on synthetic accounts. Deterministic tests, not native qualification.
describe('provider translation Grok boundary', () => {
	const grokVersion = TRANSLATION_PROVIDER_VERSIONS.grok.testedVersions[0];
	const claudeVersion = TRANSLATION_PROVIDER_VERSIONS['claude-code'].testedVersions[0];

	async function claudeToGrok(options: { grokAccount?: boolean; grokBinary?: string } = {}) {
		const root = await fs.realpath(
			await fs.mkdtemp(path.join(os.tmpdir(), 'translation-grok-boundary-'))
		);
		const claudeAccount = path.join(root, 'claude');
		const grokAccount = path.join(root, 'grok');
		const projectRoot = path.join(root, 'project');
		await fs.mkdir(projectRoot);
		if (options.grokAccount !== false) await fs.mkdir(grokAccount);
		const transcript = path.join(
			claudeAccount,
			'projects',
			encodeClaudeProjectPath(projectRoot),
			'native-one.jsonl'
		);
		await fs.mkdir(path.dirname(transcript), { recursive: true });
		await fs.writeFile(
			transcript,
			[
				{
					type: 'user',
					uuid: 'u1',
					timestamp: '2026-01-01T00:00:00Z',
					message: { role: 'user', content: 'SYNTHETIC-question' },
				},
				{
					type: 'assistant',
					uuid: 'a1',
					parentUuid: 'u1',
					timestamp: '2026-01-01T00:00:01Z',
					message: { role: 'assistant', content: [{ type: 'text', text: 'SYNTHETIC-answer' }] },
				},
			]
				.map((row) => JSON.stringify(row))
				.join('\n') + '\n'
		);
		let stored = [
			createMockSession({
				id: 'agent',
				toolType: 'claude-code',
				cwd: projectRoot,
				projectRoot,
				customEnvVars: { CLAUDE_CONFIG_DIR: claudeAccount },
				activeTabId: 'tab',
				aiTabs: [createMockAITab({ id: 'tab', agentSessionId: 'native-one', inputValue: 'draft' })],
			}),
		];
		const sessionsStore = {
			get: vi.fn(() => stored),
			set: vi.fn((_key: string, next: typeof stored) => {
				stored = next;
			}),
		};
		vi.mocked(execFileNoThrow).mockImplementation(async (binary: string) => ({
			exitCode: 0,
			stdout: binary.endsWith('grok') ? (options.grokBinary ?? grokVersion) : claudeVersion,
			stderr: '',
		}));
		vi.mocked(execGitReadOnly).mockResolvedValue({ exitCode: 1, stdout: '', stderr: '' });
		vi.mocked(getHistoryManager).mockReturnValue({ getEntries: vi.fn(async () => []) } as any);
		// The archive lives in the app's data folder; here it is an in-memory map.
		const journals = new Map<string, TranslationJournal>();
		vi.spyOn(TranslationArchive.prototype, 'checkpoint').mockResolvedValue(undefined);
		vi.spyOn(TranslationArchive.prototype, 'write').mockImplementation(async (journal) => {
			journals.set(journal.plan.id, structuredClone(journal));
		});
		vi.spyOn(TranslationArchive.prototype, 'markLatest').mockResolvedValue(undefined);
		vi.spyOn(TranslationArchive.prototype, 'read').mockImplementation(async (_agent, id) => {
			const journal = journals.get(id);
			if (!journal) throw new Error('No journal');
			return structuredClone(journal);
		});
		const service = new ProviderTranslationService({
			sessionsStore,
			settingsStore: { get: vi.fn(() => ({})) },
			agentConfigsStore: {
				get: vi.fn(() => ({
					grok: { model: 'grok-synthetic-model', customEnvVars: { GROK_HOME: grokAccount } },
				})),
			},
			getAgentDetector: () => ({
				getAgent: async (provider: string) => ({ path: `/isolated/bin/${provider}` }),
			}),
			getProcessManager: () => ({ get: () => undefined }),
		} as unknown as ProviderTranslationDependencies);
		return {
			transcript,
			service,
			sessionsStore,
			stored: () => stored[0],
			setStored: (next: (typeof stored)[0]) => {
				stored = [next];
			},
			cleanup: () => fs.rm(root, { recursive: true, force: true }),
		};
	}

	/** The service's own gate is under test here, so the real transaction runs. */
	async function realApply() {
		const actual = await vi.importActual<
			typeof import('../../shared/maestro-lib/translation/transaction')
		>('../../shared/maestro-lib/translation/transaction');
		vi.mocked(applyTranslation).mockReset().mockImplementation(actual.applyTranslation);
	}

	it('plans Claude to Grok as ready but unverified, lists the Grok warnings and changes nothing', async () => {
		const fixture = await claudeToGrok();
		try {
			const report = await fixture.service.run({
				agentId: 'agent',
				destination: 'grok',
				action: 'plan',
			});
			expect(report.success).toBe(true);
			const plan = report.plan!;
			expect(plan.status).toBe('ready');
			expect(plan.verification).toBe('unverified');
			expect(plan.source.provider).toBe('claude-code');
			expect(plan.destination).toMatchObject({ provider: 'grok', version: grokVersion });
			expect(plan.limitations.map((l) => l.code)).toEqual(
				expect.arrayContaining([
					'unverified-native-resume',
					'grok-native-replay-absent',
					'grok-search-index-unaffected',
					'context-capacity-unknown',
				])
			);
			expect(plan.limitations.every((l) => l.severity === 'warning')).toBe(true);
			expect(plan.tabs).toEqual([expect.objectContaining({ tabId: 'tab', records: 2 })]);
			// A plan is a preview: the stored agent is never switched by it.
			expect(fixture.sessionsStore.set).not.toHaveBeenCalled();
			expect(fixture.stored().toolType).toBe('claude-code');
		} finally {
			await fixture.cleanup();
		}
	});

	it('plans a tab whose native transcript is gone as a warning, never an error (#2406)', async () => {
		const fixture = await claudeToGrok();
		try {
			await fs.unlink(fixture.transcript);
			const report = await fixture.service.run({
				agentId: 'agent',
				destination: 'grok',
				action: 'plan',
			});
			expect(report.success).toBe(true);
			const plan = report.plan!;
			expect(plan.status).toBe('ready');
			expect(plan.limitations).toContainEqual(
				expect.objectContaining({
					code: 'native-session-missing',
					severity: 'warning',
					tabId: 'tab',
				})
			);
			expect(plan.tabs).toEqual([
				expect.objectContaining({ tabId: 'tab', sourceSessionId: 'native-one', records: 0 }),
			]);
		} finally {
			await fixture.cleanup();
		}
	});

	it('plans a missing transcript the checkpoint already observed as a warning, not truncated history (#2406)', async () => {
		const fixture = await claudeToGrok();
		try {
			const first = await fixture.service.run({
				agentId: 'agent',
				destination: 'grok',
				action: 'plan',
			});
			expect(first.plan!.tabs[0].records).toBeGreaterThan(0);
			const written = vi.mocked(TranslationArchive.prototype.write).mock.calls.at(-1)![0];
			// The checkpoint a previous translation of this tab left behind.
			vi.mocked(TranslationArchive.prototype.checkpoint).mockResolvedValue({
				...written.checkpoint!,
				conversations: written.conversations,
			});
			expect(Object.keys(written.checkpoint!.observed).length).toBeGreaterThan(0);
			await fs.unlink(fixture.transcript);
			const report = await fixture.service.run({
				agentId: 'agent',
				destination: 'grok',
				action: 'plan',
			});
			expect(report.success).toBe(true);
			const plan = report.plan!;
			expect(plan.status).toBe('ready');
			expect(plan.limitations).not.toContainEqual(
				expect.objectContaining({ code: 'truncated-native-history' })
			);
			expect(plan.limitations).toContainEqual(
				expect.objectContaining({ code: 'native-session-missing', tabId: 'tab' })
			);
			expect(plan.tabs).toEqual([expect.objectContaining({ tabId: 'tab', records: 0 })]);
		} finally {
			await fixture.cleanup();
		}
	});

	it('carries a tab whose parked transcript is gone without re-reading that file at apply (#2406)', async () => {
		const fixture = await claudeToGrok();
		try {
			const root = path.resolve(fixture.transcript, '../../../..');
			const agent = fixture.stored();
			fixture.setStored({
				...agent,
				aiTabs: [
					{ ...agent.aiTabs[0], providerSessions: { grok: { agentSessionId: 'parked-grok' } } },
				],
			} as typeof agent);
			// A previous migration of this tab archived the parked Grok transcript; its file is gone now.
			const archived = {
				...translationArtifact(
					'transcript',
					'grok:parked-grok',
					'parked-grok/chat_history.jsonl',
					Buffer.from('SYNTHETIC-parked')
				),
				sourcePath: path.join(
					root,
					'grok',
					'sessions',
					'gone',
					'parked-grok',
					'chat_history.jsonl'
				),
			};
			// An older round's transcript of this tab, archived the same way; its file is gone too.
			const older = translationArtifact(
				'transcript',
				path.join(path.dirname(fixture.transcript), 'older-claude.jsonl'),
				'older-claude.jsonl',
				Buffer.from('SYNTHETIC-older')
			);
			vi.mocked(TranslationArchive.prototype.checkpoint).mockResolvedValue({
				observed: {},
				lineage: {},
				conversations: [
					{
						tabId: 'tab',
						nativeSessionId: 'native-one',
						identity: { provider: 'claude-code' },
						records: [],
						artifacts: [older, archived],
						limitations: [],
					},
				],
				resources: [],
				resourceBases: {},
				providerRoots: {},
			} as any);
			const report = await fixture.service.run({
				agentId: 'agent',
				destination: 'grok',
				action: 'plan',
			});
			expect(report.success).toBe(true);
			expect(report.plan!.status).toBe('ready');
			expect(report.plan!.limitations).toContainEqual(
				expect.objectContaining({
					code: 'native-session-missing',
					tabId: 'tab',
					message: expect.stringContaining('The source conversation is still carried'),
				})
			);
			const journal = await new TranslationArchive('/unused').read('agent', report.plan!.id);
			// Every inherited transcript keeps its archived bytes, marked so apply does not look
			// for its file; the source transcript this plan read is still checked at apply.
			const artifacts = journal.conversations[0].artifacts;
			for (const inherited of [archived, older])
				expect(artifacts).toContainEqual(
					expect.objectContaining({
						id: inherited.id,
						bytesBase64: inherited.bytesBase64,
						metadata: { archivedOnly: true },
					})
				);
			const source = artifacts.find((artifact) => artifact.sourcePath === fixture.transcript);
			expect(source?.metadata?.archivedOnly).toBeUndefined();
			const host = (fixture.service as any).host(journal);
			await expect(host.assertSourceUnchanged(journal)).resolves.toBeUndefined();
			await fs.appendFile(fixture.transcript, '\n');
			await expect(host.assertSourceUnchanged(journal)).rejects.toThrow(
				'Native source changed since preflight'
			);
		} finally {
			await fixture.cleanup();
		}
	});

	it('refuses an unaccepted Grok plan and reaches staging only with explicit acceptance', async () => {
		const fixture = await claudeToGrok();
		try {
			await realApply();
			const refused = await fixture.service.run({
				agentId: 'agent',
				destination: 'grok',
				action: 'apply',
			});
			expect(refused.success).toBe(false);
			expect(refused.result?.state).toBe('refused');
			expect(refused.error).toContain('Grok');
			expect(fixture.sessionsStore.set).not.toHaveBeenCalled();
			// Acceptance passes the gate; the first effect past it is the agent lock.
			vi.spyOn(TranslationArchive.prototype, 'lock').mockRejectedValue(
				new Error('SYNTHETIC-LOCK-REACHED')
			);
			const accepted = await fixture.service.run({
				agentId: 'agent',
				destination: 'grok',
				action: 'apply',
				acceptLimitations: true,
			});
			expect(accepted.success).toBe(false);
			expect(accepted.error).toContain('SYNTHETIC-LOCK-REACHED');
			expect(fixture.stored().toolType).toBe('claude-code');
		} finally {
			await fixture.cleanup();
		}
	});

	it.each([
		{ name: 'a never-used Grok account', code: 'destination-account-missing', grokAccount: false },
		{ name: 'an unqualified Grok version', code: 'unknown-version', grokBinary: '9.9.9' },
	])('blocks $name, and acceptance cannot apply it', async ({ code, ...options }) => {
		const fixture = await claudeToGrok(options);
		try {
			await realApply();
			const report = await fixture.service.run({
				agentId: 'agent',
				destination: 'grok',
				action: 'plan',
			});
			expect(report.plan?.status).toBe('blocked');
			expect(report.plan?.limitations).toContainEqual(
				expect.objectContaining({ code, severity: 'block' })
			);
			const lock = vi.spyOn(TranslationArchive.prototype, 'lock');
			const applied = await fixture.service.run({
				agentId: 'agent',
				destination: 'grok',
				action: 'apply',
				planId: report.plan!.id,
				acceptLimitations: true,
			});
			expect(applied.success).toBe(false);
			expect(applied.result?.state).toBe('refused');
			expect(lock).not.toHaveBeenCalled();
			expect(fixture.sessionsStore.set).not.toHaveBeenCalled();
			expect(fixture.stored().toolType).toBe('claude-code');
		} finally {
			await fixture.cleanup();
		}
	});

	it('refuses a stale reviewed Grok plan after the source history moves', async () => {
		const fixture = await claudeToGrok();
		try {
			const reviewed = await fixture.service.run({
				agentId: 'agent',
				destination: 'grok',
				action: 'plan',
			});
			await fs.appendFile(
				fixture.transcript,
				JSON.stringify({
					type: 'user',
					uuid: 'u2',
					parentUuid: 'a1',
					message: { role: 'user', content: 'SYNTHETIC-later-turn' },
				}) + '\n'
			);
			vi.mocked(applyTranslation).mockReset();
			const report = await fixture.service.run({
				agentId: 'agent',
				destination: 'grok',
				action: 'apply',
				planId: reviewed.plan!.id,
				acceptLimitations: true,
			});
			expect(report).toMatchObject({
				success: false,
				error: 'Preflight changed. Review the new plan before apply.',
			});
			expect(report.plan?.tabs[0].records).toBe(3);
			expect(applyTranslation).not.toHaveBeenCalled();
			expect(fixture.sessionsStore.set).not.toHaveBeenCalled();
		} finally {
			await fixture.cleanup();
		}
	});

	it('cannot be bypassed by editing the stored toolType to Grok after review', async () => {
		const fixture = await claudeToGrok();
		try {
			const reviewed = await fixture.service.run({
				agentId: 'agent',
				destination: 'grok',
				action: 'plan',
			});
			fixture.setStored({ ...fixture.stored(), toolType: 'grok' });
			vi.mocked(applyTranslation).mockReset();
			const report = await fixture.service.run({
				agentId: 'agent',
				destination: 'grok',
				action: 'apply',
				planId: reviewed.plan!.id,
				acceptLimitations: true,
			});
			expect(report.success).toBe(false);
			expect(report.error).toBe('Preflight changed. Review the new plan before apply.');
			// The edited agent reads as Grok on its default account, not the selected one,
			// so the fresh plan is the undeclared Grok to Grok move and reads no native records.
			expect(report.plan?.status).toBe('blocked');
			expect(report.plan?.limitations).toContainEqual(
				expect.objectContaining({ code: 'unsupported-direction', severity: 'block' })
			);
			expect(report.plan?.counts.records).toBe(0);
			expect(applyTranslation).not.toHaveBeenCalled();
			// The reviewed journal itself refuses to stage against the edited agent.
			const journal = await new TranslationArchive('/unused').read('agent', reviewed.plan!.id);
			await expect(
				(fixture.service as any).host(journal).assertSourceUnchanged(journal)
			).rejects.toThrow('Source provider changed since preflight');
			// The field edit gave no tab a Grok session and recorded no migration.
			expect(fixture.stored().aiTabs[0].agentSessionId).toBe('native-one');
			expect(fixture.stored().providerMigration).toBeUndefined();
		} finally {
			await fixture.cleanup();
		}
	});
});

describe('provider translation round trip', () => {
	it('resolves the destination account the agent parked, not the global default', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-round-trip-'));
		try {
			const own = path.join(root, 'own-claude');
			const global = path.join(root, 'global-claude');
			const projectRoot = path.join(root, 'project');
			await Promise.all([own, global, projectRoot].map((dir) => fs.mkdir(dir)));
			vi.mocked(execFileNoThrow).mockResolvedValue({ exitCode: 0, stdout: '2.1.302', stderr: '' });
			vi.mocked(execGitReadOnly).mockResolvedValue({ exitCode: 1, stdout: '', stderr: '' });
			const session = createMockSession({
				toolType: 'codex',
				cwd: projectRoot,
				projectRoot,
				customEnvVars: { CODEX_HOME: path.join(root, 'codex') },
				providerOverrides: { 'claude-code': { customEnvVars: { CLAUDE_CONFIG_DIR: own } } },
			});
			const service = new ProviderTranslationService({
				sessionsStore: { get: vi.fn(() => [session]) },
				settingsStore: { get: vi.fn(() => ({})) },
				agentConfigsStore: {
					get: vi.fn(() => ({ 'claude-code': { customEnvVars: { CLAUDE_CONFIG_DIR: global } } })),
				},
				getAgentDetector: () => ({ getAgent: async () => ({ path: '/mock/claude' }) }),
				getProcessManager: () => ({ get: () => undefined }),
			} as unknown as ProviderTranslationDependencies);
			const destination = await (service as any).identity(session, 'claude-code', false);
			expect(destination.accountRoot).toBe(await fs.realpath(own));
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it('lands back on the agent own settings and parks the ones it leaves', async () => {
		const tab = createMockAITab({ id: 'one', agentSessionId: 'codex-one' } as any);
		let stored = [
			createMockSession({
				id: 'agent',
				toolType: 'codex',
				aiTabs: [tab],
				customModel: 'gpt-synthetic',
				customEnvVars: { CODEX_HOME: '/isolated/codex', RITTO: 'IS A GOOD DOG' },
				projectKnowledge: { memoryDirectory: '/isolated/own-claude/memory' },
				providerOverrides: {
					'claude-code': {
						customModel: 'opus-synthetic',
						customEnvVars: {
							CLAUDE_CONFIG_DIR: '/isolated/own-claude',
							OWN: 'kept',
						},
					},
				},
			}),
		];
		const sessionsStore = {
			get: vi.fn(() => stored),
			set: vi.fn((_key: string, next: typeof stored) => {
				stored = next;
			}),
		};
		const journal = {
			plan: {
				id: 'back',
				agentId: 'agent',
				source: { provider: 'codex', accountRoot: '/isolated/codex' },
				destination: { provider: 'claude-code', accountRoot: '/isolated/own-claude' },
			},
			resources: [],
			mappings: [
				{
					tabId: 'one',
					sourceSessionId: 'codex-one',
					destinationSessionId: 'claude-one',
					artifacts: [],
					lineage: {},
				},
			],
		} as unknown as TranslationJournal;
		const service = new ProviderTranslationService({
			sessionsStore,
			agentConfigsStore: { get: vi.fn(() => ({})) },
		} as unknown as ProviderTranslationDependencies);
		await (service as any).host(journal).commit(journal);
		const agent = stored[0];
		expect(agent.toolType).toBe('claude-code');
		expect(agent.customModel).toBe('opus-synthetic');
		expect(agent.customEnvVars).toEqual({ CLAUDE_CONFIG_DIR: '/isolated/own-claude', OWN: 'kept' });
		expect(agent.providerOverrides).toEqual({
			codex: {
				customModel: 'gpt-synthetic',
				customEnvVars: { CODEX_HOME: '/isolated/codex', RITTO: 'IS A GOOD DOG' },
			},
		});
		expect(agent.aiTabs[0].agentSessionId).toBe('claude-one');
		// Claude loads its own memory, so nothing is named for it.
		expect(agent.projectKnowledge).toBeUndefined();
	});

	it('points Codex at the live Claude memory, so there is no copy to bring back', async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'translation-live-')));
		try {
			const projectRoot = path.join(root, 'project');
			const accountRoot = path.join(root, 'claude');
			await fs.mkdir(projectRoot);
			await fs.mkdir(accountRoot);
			let stored = [createMockSession({ id: 'agent', toolType: 'claude-code', aiTabs: [] })];
			const service = new ProviderTranslationService({
				sessionsStore: {
					get: vi.fn(() => stored),
					set: vi.fn((_key: string, next: typeof stored) => {
						stored = next;
					}),
				},
				agentConfigsStore: { get: vi.fn(() => ({})) },
			} as unknown as ProviderTranslationDependencies);
			const journal = {
				plan: {
					id: 'out',
					agentId: 'agent',
					source: { provider: 'claude-code', version: '2.1.296', accountRoot, projectRoot },
					destination: { provider: 'codex', accountRoot: path.join(root, 'codex'), projectRoot },
				},
				resources: [],
				mappings: [],
			} as unknown as TranslationJournal;
			await (service as any).host(journal).commit(journal);
			expect(stored[0].toolType).toBe('codex');
			expect(stored[0].projectKnowledge).toEqual({
				memoryDirectory: resolveClaudeMemoryPath(projectRoot, accountRoot),
			});
			expect(JSON.stringify(stored[0].customEnvVars ?? {})).not.toContain('KNOWLEDGE');
			expect(await fs.readdir(projectRoot)).toEqual([]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
