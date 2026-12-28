import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../main/stores/getters', () => ({ getSessionsStore: vi.fn() }));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../../main/utils/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../../../main/utils/app-user-data', () => ({ getAppUserDataDir: vi.fn() }));
vi.mock('../../../../main/memory-location', () => ({
	claudeMemoryProjectRoot: vi.fn(async (project: string) => project),
}));
vi.mock('../../../../shared/maestro-lib/translation/resources', () => ({
	resolveProjectMemory: vi.fn(),
}));

import { getSessionsStore } from '../../../../main/stores/getters';
import { migrateProviderKnowledgeBindings } from '../../../../main/stores/migrations/provider-knowledge-binding';
import { getAppUserDataDir } from '../../../../main/utils/app-user-data';
import { translationHash } from '../../../../shared/maestro-lib/translation/identity';
import { resolveProjectMemory } from '../../../../shared/maestro-lib/translation/resources';

const AGENT_HASH = 'a'.repeat(64);
const OPERATION = '11111111-2222-4333-8444-555555555555';

describe('migrateProviderKnowledgeBindings', () => {
	let root: string;
	let copy: string;
	let store: string;
	let agents: any[];
	const set = vi.fn((_key: string, next: any[]) => {
		agents = next;
	});

	const put = async (directory: string, files: Record<string, string>) => {
		await fs.mkdir(directory, { recursive: true });
		for (const [name, body] of Object.entries(files))
			await fs.writeFile(path.join(directory, name), body);
	};
	const stored = async () =>
		Object.fromEntries(
			await Promise.all(
				(await fs.readdir(store)).map(async (name) => [
					name,
					await fs.readFile(path.join(store, name), 'utf8'),
				])
			)
		);
	/** The bytes the switch archived, which are what the copy started from. */
	const archive = async (...bodies: string[]) => {
		const directory = path.join(
			root,
			'data',
			'provider-translations',
			AGENT_HASH,
			'operations',
			OPERATION
		);
		await put(
			directory,
			Object.fromEntries(bodies.map((body) => [`${translationHash(body)}.bytes`, body]))
		);
	};

	beforeEach(async () => {
		vi.clearAllMocks();
		root = await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge-migration-'));
		copy = path.join(root, 'project/.maestro/provider-knowledge', AGENT_HASH, OPERATION);
		store = path.join(root, 'claude-memory');
		vi.mocked(getAppUserDataDir).mockReturnValue(path.join(root, 'data'));
		vi.mocked(resolveProjectMemory).mockResolvedValue({
			directory: store,
			subagentDirectories: [],
			limitations: [],
		});
		vi.mocked(getSessionsStore).mockReturnValue({ get: () => agents, set } as any);
	});
	afterEach(() => fs.rm(root, { recursive: true, force: true }));

	it('brings back what the copy gained, keeps both sides of a conflict, and is safe to repeat', async () => {
		const index = '- [Old](old.md) - old\n';
		await archive(index, 'old base', 'edited base', 'both base', 'stale base');
		await put(store, {
			'MEMORY.md': `${index}- [Real](real.md) - real\n`,
			'old.md': 'old base',
			'edited.md': 'edited base',
			'both.md': 'real edit',
			'stale.md': 'newer real edit',
			'real.md': 'real only',
		});
		await put(path.join(copy, 'memory'), {
			'MEMORY.md': `${index}- [New](new.md) - new\n- [Gone](gone.md) - no file\n`,
			'old.md': 'old base',
			'edited.md': 'edited in the copy',
			'both.md': 'copy edit',
			'stale.md': 'stale base',
			'new.md': 'copy only',
		});
		const bound = {
			id: 'a',
			name: 'Agent',
			toolType: 'claude-code',
			cwd: '/p',
			customEnvVars: { KEEP: '1', MAESTRO_TRANSLATION_KNOWLEDGE: copy },
			providerTranslationKnowledgeDirectory: copy,
		};
		agents = [bound, { id: 'b', name: 'Other', toolType: 'codex', cwd: '/q' }];
		const other = agents[1];

		await migrateProviderKnowledgeBindings();

		const merged = await stored();
		expect(merged).toEqual({
			'MEMORY.md': `${index}- [Real](real.md) - real\n- [New](new.md) - new\n- [both-provider-switch](both-provider-switch.md) - a second version from a provider switch\n`,
			'old.md': 'old base',
			'edited.md': 'edited in the copy',
			'both.md': 'real edit',
			'both-provider-switch.md': 'copy edit',
			'stale.md': 'newer real edit',
			'real.md': 'real only',
			'new.md': 'copy only',
		});
		// Claude finds its own memory, so it gets no pointer.
		expect(agents[0]).toEqual({
			id: 'a',
			name: 'Agent',
			toolType: 'claude-code',
			cwd: '/p',
			customEnvVars: { KEEP: '1' },
		});
		expect(agents[1]).toBe(other);

		// A second agent bound to the same copy adds nothing.
		agents = [bound];
		await migrateProviderKnowledgeBindings();
		expect(await stored()).toEqual(merged);
	});

	it('points a bound Codex agent at the real memory and clears a parked binding too', async () => {
		await put(path.join(copy, 'memory'), { 'new.md': 'from codex' });
		agents = [
			{
				id: 'live',
				name: 'Live',
				toolType: 'codex',
				cwd: '/p',
				customEnvVars: { MAESTRO_TRANSLATION_KNOWLEDGE: copy },
				providerOverrides: { 'claude-code': { customEnvVars: { CLAUDE_CONFIG_DIR: '/own' } } },
			},
			{
				id: 'parked',
				name: 'Parked',
				toolType: 'codex',
				cwd: '/p',
				providerOverrides: {
					'claude-code': {
						customModel: 'm',
						customEnvVars: { MAESTRO_TRANSLATION_KNOWLEDGE: copy },
					},
				},
			},
		];
		await migrateProviderKnowledgeBindings();
		expect(resolveProjectMemory).toHaveBeenCalledWith(
			expect.objectContaining({ projectRoot: '/p', accountRoot: '/own' })
		);
		expect(await stored()).toEqual({ 'new.md': 'from codex' });
		expect(agents[0].projectKnowledge).toEqual({ memoryDirectory: store });
		expect(agents[1].projectKnowledge).toBeUndefined();
		expect(JSON.stringify(agents)).not.toContain('MAESTRO_TRANSLATION_KNOWLEDGE');
		expect(agents[1].providerOverrides['claude-code'].customModel).toBe('m');
	});

	it('drops a leftover field without merging a copy the user already unbound', async () => {
		await put(path.join(copy, 'memory'), { 'new.md': 'already handled' });
		agents = [
			{
				id: 'a',
				name: 'Agent',
				toolType: 'claude-code',
				cwd: '/p',
				providerTranslationKnowledgeDirectory: copy,
			},
		];
		await migrateProviderKnowledgeBindings();
		expect(agents[0]).not.toHaveProperty('providerTranslationKnowledgeDirectory');
		await expect(fs.stat(store)).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it('merges nothing from a copy behind a link, or into memory that is not the project own', async () => {
		const outside = path.join(root, 'outside');
		await put(outside, { 'private.md': 'not a project memory' });
		await fs.mkdir(copy, { recursive: true });
		await fs.symlink(outside, path.join(copy, 'memory'), 'junction');
		const bound = {
			id: 'a',
			name: 'Agent',
			toolType: 'codex',
			cwd: '/p',
			customEnvVars: { MAESTRO_TRANSLATION_KNOWLEDGE: copy },
		};
		agents = [bound];
		await migrateProviderKnowledgeBindings();

		await fs.rm(path.join(copy, 'memory'));
		await put(path.join(copy, 'memory'), { 'new.md': 'from codex' });
		vi.mocked(resolveProjectMemory).mockResolvedValue({ subagentDirectories: [], limitations: [] });
		await migrateProviderKnowledgeBindings();

		await expect(fs.stat(store)).rejects.toMatchObject({ code: 'ENOENT' });
		expect(agents).toEqual([bound]);
	});

	it('never writes through a link inside the real memory folder', async () => {
		const outside = path.join(root, 'outside');
		await put(outside, { 'note.md': 'not a memory' });
		await fs.mkdir(store);
		await fs.symlink(outside, path.join(store, 'topics'), 'junction');
		await put(path.join(copy, 'memory', 'topics'), { 'note.md': 'copy text', 'new.md': 'new' });
		const bound = {
			id: 'a',
			name: 'Agent',
			toolType: 'codex',
			cwd: '/p',
			customEnvVars: { MAESTRO_TRANSLATION_KNOWLEDGE: copy },
		};
		agents = [bound];
		await migrateProviderKnowledgeBindings();
		expect(await fs.readdir(outside)).toEqual(['note.md']);
		expect(await fs.readFile(path.join(outside, 'note.md'), 'utf8')).toBe('not a memory');
		expect(agents).toEqual([bound]);
	});

	it('leaves an SSH agent and an agent it cannot migrate as they were, and writes nothing when none is bound', async () => {
		const remote = {
			id: 'ssh',
			name: 'Remote',
			toolType: 'codex',
			cwd: '/p',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'host' },
			customEnvVars: { MAESTRO_TRANSLATION_KNOWLEDGE: copy },
		};
		const foreign = {
			id: 'odd',
			name: 'Odd',
			toolType: 'codex',
			cwd: '/p',
			customEnvVars: { MAESTRO_TRANSLATION_KNOWLEDGE: path.join(root, 'somewhere') },
		};
		agents = [remote, foreign];
		await migrateProviderKnowledgeBindings();
		agents = [{ id: 'plain', name: 'Plain', toolType: 'codex', cwd: '/p' }];
		await migrateProviderKnowledgeBindings();
		expect(set).not.toHaveBeenCalled();
	});
});
