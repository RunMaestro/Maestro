import {
	analyzeMemoryLinks,
	resolveClaudeMemoryPath,
	resolveMemoryRepositoryRoot,
} from '../../shared/maestro-lib/translation/memory';
import { getAgentCapabilities } from '../../shared/maestro-lib/providers/capabilities';
/**
 * Tests for memory-manager.ts - project memory CRUD operations.
 *
 * Uses a per-test temporary directory passed explicitly as homeDir so we
 * never touch the user's real ~/.claude/projects/<encoded>/memory/.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

import {
	memoryLayoutFor,
	resolveProviderMemoryLayout,
	type MemoryLayout,
	listMemoryEntries,
	readMemoryEntry,
	readMemoryEntryWithVersion,
	writeMemoryEntry,
	MemoryWriteConflictError,
	PROVIDER_LOCK_ACTIVE_MS,
	ABSENT_MEMORY_VERSION,
	createMemoryEntry,
	deleteMemoryEntry,
	searchMemoryEntries,
	findOrphanMemories,
} from '../../main/memory-manager';
import { canCreateFileSymlink } from '../helpers/symlink';

let tempHome: string;

/** Claude's per-project store under a throwaway account dir. */
const claude = (projectPath: string) =>
	memoryLayoutFor('claude-code', { projectPath, accountDir: path.join(tempHome, '.claude') });

/** Codex's per-account store under a throwaway CODEX_HOME. */
const codex = () =>
	memoryLayoutFor('codex', { projectPath: '/ignored', accountDir: path.join(tempHome, '.codex') });

describe('memory-manager', () => {
	beforeEach(() => {
		tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-memory-test-'));
	});

	afterEach(() => {
		try {
			fs.rmSync(tempHome, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	it('resolves repository memory identity separately from worktree session cwd', async () => {
		const repositoryRoot = path.join(tempHome, 'repo');
		const worktree = path.join(tempHome, 'repo-worktrees', 'branch');
		expect(
			await resolveMemoryRepositoryRoot(worktree, async () => path.join(repositoryRoot, '.git'))
		).toBe(repositoryRoot);
		const plain = path.join(tempHome, 'plain');
		expect(await resolveMemoryRepositoryRoot(plain, async () => undefined)).toBe(plain);
	});
	it('reads and edits the explicitly resolved translated directory without touching a native home', async () => {
		const managed = path.join(tempHome, 'managed/memory');
		const layout = { ...claude('/project'), directoryPath: managed };
		await writeMemoryEntry(layout, 'MEMORY.md', 'Managed knowledge');
		expect(await readMemoryEntry(layout, 'MEMORY.md')).toBe('Managed knowledge');
		expect((await listMemoryEntries(layout)).directoryPath).toBe(managed);
		expect(fs.existsSync(path.join(tempHome, '.claude'))).toBe(false);
	});
	it('resolves the memory directory using the Claude project-path encoding', () => {
		const dir = claude('/Users/me/Projects/My App').directoryPath;
		expect(dir).toBe(
			path.join(tempHome, '.claude', 'projects', '-Users-me-Projects-My-App', 'memory')
		);
	});

	it('refuses providers without a memory store', () => {
		expect(() => memoryLayoutFor('opencode', { projectPath: '/p', accountDir: tempHome })).toThrow(
			/not supported/
		);
	});

	it.each(['account-a', 'account-b'])(
		'does not certify native Grok memory from rules in %s',
		async (account) => {
			const project = path.join(tempHome, 'project');
			const home = path.join(tempHome, account);
			fs.mkdirSync(project, { recursive: true });
			fs.mkdirSync(home, { recursive: true });
			const rules = path.join(project, 'AGENTS.md');
			fs.writeFileSync(rules, 'Ordinary project instructions, not a memory binding.');
			expect(getAgentCapabilities('grok').supportsProjectMemory).toBe(false);
			const refusal = /Grok native project memory is not supported.*Project rules do not establish/;
			// The layout itself refuses, so no memory operation can be reached for native Grok.
			expect(() => memoryLayoutFor('grok', { projectPath: project, accountDir: home })).toThrow(
				refusal
			);
			expect(fs.readdirSync(home)).toEqual([]);
			expect(fs.readdirSync(project)).toEqual(['AGENTS.md']);
			expect(fs.readFileSync(rules, 'utf8')).toBe(
				'Ordinary project instructions, not a memory binding.'
			);
		}
	);

	describe('bound Grok project knowledge', () => {
		let project: string;
		let bound: string;
		let other: string;
		let layout: MemoryLayout;
		beforeEach(() => {
			project = path.join(tempHome, 'project');
			bound = path.join(project, '.maestro', 'provider-knowledge', 'account-a', 'memory');
			layout = {
				...memoryLayoutFor('claude-code', { projectPath: project, accountDir: bound }),
				directoryPath: bound,
				boundKnowledge: true,
			};
			other = path.join(tempHome, 'account-b', 'global.md');
			fs.mkdirSync(path.dirname(other), { recursive: true });
			fs.writeFileSync(other, 'Other account knowledge [[lonely]]');
		});

		afterEach(() => {
			expect(fs.readFileSync(other, 'utf8')).toBe('Other account knowledge [[lonely]]');
			expect(fs.readdirSync(path.dirname(other))).toEqual(['global.md']);
			expect(fs.existsSync(path.join(tempHome, '.grok'))).toBe(false);
			expect(fs.existsSync(path.join(tempHome, '.claude'))).toBe(false);
		});

		it('creates a missing bound directory and preserves exclusive create and index protection', async () => {
			expect(await listMemoryEntries(layout)).toMatchObject({
				directoryPath: bound,
				exists: false,
				entries: [],
				stats: { fileCount: 0, totalBytes: 0 },
			});
			expect(fs.existsSync(bound)).toBe(false);
			await createMemoryEntry(layout, 'note.md', 'first');
			await expect(createMemoryEntry(layout, 'note.md', 'overwrite')).rejects.toThrow(
				/already exists/
			);
			expect(await readMemoryEntry(layout, 'note.md')).toBe('first');
			await writeMemoryEntry(layout, 'note.md', 'changed');
			expect(await readMemoryEntry(layout, 'note.md')).toBe('changed');
			await writeMemoryEntry(layout, 'MEMORY.md', '[[note]]');
			await expect(deleteMemoryEntry(layout, 'MEMORY.md')).rejects.toThrow(/cannot be deleted/);
			await deleteMemoryEntry(layout, 'note.md');
			expect((await listMemoryEntries(layout)).entries.map((entry) => entry.name)).toEqual([
				'MEMORY.md',
			]);
		});

		it.each(['../global.md', '..\\global.md', 'nested/global.md', '', 'note.txt'])(
			'rejects unsafe bound filename %j before creating directories',
			async (filename) => {
				for (const operation of [
					() => readMemoryEntry(layout, filename),
					() => writeMemoryEntry(layout, filename, 'changed'),
					() => createMemoryEntry(layout, filename, 'changed'),
					() => deleteMemoryEntry(layout, filename),
				])
					await expect(operation()).rejects.toThrow(/Unsafe memory filename|must end with/);
				expect(fs.existsSync(bound)).toBe(false);
			}
		);

		it.skipIf(!canCreateFileSymlink)(
			'excludes another account symlink from list, search, orphan analysis and direct operations',
			async () => {
				await writeMemoryEntry(layout, 'MEMORY.md', '[[escape]]');
				await writeMemoryEntry(layout, 'lonely.md', 'Selected project knowledge');
				const link = path.join(bound, 'escape.md');
				fs.symlinkSync(other, link, 'file');
				const list = await listMemoryEntries(layout);
				expect(list.entries.map((entry) => entry.name)).toEqual(['MEMORY.md', 'lonely.md']);
				expect(list.stats.totalBytes).toBe(
					Buffer.byteLength('[[escape]]Selected project knowledge')
				);
				expect(await searchMemoryEntries(layout, 'Other account')).toEqual([]);
				expect(await searchMemoryEntries(layout, 'Selected project')).toEqual([
					{ name: 'lonely.md', matchedName: false, snippet: 'Selected project knowledge' },
				]);
				expect(await findOrphanMemories(layout)).toEqual({
					orphans: ['lonely.md'],
					brokenLinks: [{ source: 'MEMORY.md', target: 'escape' }],
				});
				for (const operation of [
					() => readMemoryEntry(layout, 'escape.md'),
					() => createMemoryEntry(layout, 'escape.md', 'changed'),
					() => deleteMemoryEntry(layout, 'escape.md'),
				])
					await expect(operation()).rejects.toThrow(/escapes its selected root/);
				await expect(writeMemoryEntry(layout, 'escape.md', 'changed')).rejects.toThrow(
					/symbolic link/
				);
				expect(fs.readlinkSync(link)).toBe(other);
			}
		);

		it.skipIf(!canCreateFileSymlink)(
			'cannot create an outside target through a dangling entry link',
			async () => {
				fs.mkdirSync(bound, { recursive: true });
				const absent = path.join(path.dirname(other), 'absent.md');
				const link = path.join(bound, 'dangling.md');
				fs.symlinkSync(absent, link, 'file');
				expect((await listMemoryEntries(layout)).entries).toEqual([]);
				await expect(readMemoryEntry(layout, 'dangling.md')).rejects.toMatchObject({
					code: 'ENOENT',
				});
				await expect(writeMemoryEntry(layout, 'dangling.md', 'changed')).rejects.toThrow(
					/symbolic link/
				);
				await expect(createMemoryEntry(layout, 'dangling.md', 'changed')).rejects.toThrow(
					/already exists/
				);
				expect(fs.readlinkSync(link)).toBe(absent);
				await deleteMemoryEntry(layout, 'dangling.md');
				expect(fs.readdirSync(bound)).toEqual([]);
				expect(fs.existsSync(absent)).toBe(false);
			}
		);

		it.skipIf(!canCreateFileSymlink)(
			'reads an internal alias but refuses to write through it or replace it',
			async () => {
				await createMemoryEntry(layout, 'note.md', 'original');
				const link = path.join(bound, 'alias.md');
				fs.symlinkSync('note.md', link, 'file');
				expect(await readMemoryEntry(layout, 'alias.md')).toBe('original');
				await expect(writeMemoryEntry(layout, 'alias.md', 'changed')).rejects.toThrow(
					/symbolic link/
				);
				await expect(createMemoryEntry(layout, 'alias.md', 'changed')).rejects.toThrow(
					/already exists/
				);
				expect(fs.readlinkSync(link)).toBe('note.md');
				await deleteMemoryEntry(layout, 'alias.md');
				expect(await readMemoryEntry(layout, 'note.md')).toBe('original');
			}
		);
	});

	it('returns exists:false with empty entries when the directory is missing', async () => {
		const result = await listMemoryEntries(claude('/Users/me/Projects/Empty'));
		expect(result.exists).toBe(false);
		expect(result.entries).toEqual([]);
		expect(result.stats.fileCount).toBe(0);
		expect(result.stats.totalBytes).toBe(0);
	});

	it('pins MEMORY.md to the top and sorts the rest alphabetically', async () => {
		const projectPath = '/Users/me/Projects/Pinning';
		await writeMemoryEntry(claude(projectPath), 'zebra.md', 'z');
		await writeMemoryEntry(claude(projectPath), 'alpha.md', 'a');
		await writeMemoryEntry(claude(projectPath), 'MEMORY.md', '- index');
		const result = await listMemoryEntries(claude(projectPath));
		expect(result.entries.map((e) => e.name)).toEqual(['MEMORY.md', 'alpha.md', 'zebra.md']);
	});

	it('round-trips write/read/delete for a single entry', async () => {
		const projectPath = '/Users/me/Projects/Rw';
		await writeMemoryEntry(claude(projectPath), 'note.md', 'hello');
		expect(await readMemoryEntry(claude(projectPath), 'note.md')).toBe('hello');
		await deleteMemoryEntry(claude(projectPath), 'note.md');
		const after = await listMemoryEntries(claude(projectPath));
		expect(after.entries.find((e) => e.name === 'note.md')).toBeUndefined();
	});

	it('createMemoryEntry fails if the file already exists', async () => {
		const projectPath = '/Users/me/Projects/Create';
		await createMemoryEntry(claude(projectPath), 'dup.md', 'first');
		await expect(createMemoryEntry(claude(projectPath), 'dup.md', 'second')).rejects.toThrow(
			/already exists/
		);
	});

	it('refuses filenames that would escape the memory directory', async () => {
		const projectPath = '/Users/me/Projects/Safety';
		await expect(writeMemoryEntry(claude(projectPath), '../evil.md', 'x')).rejects.toThrow(
			/Unsafe/
		);
		await expect(writeMemoryEntry(claude(projectPath), 'sub/evil.md', 'x')).rejects.toThrow(
			/Unsafe/
		);
		await expect(writeMemoryEntry(claude(projectPath), 'no-extension', 'x')).rejects.toThrow(
			/must end with \.md/
		);
	});

	it('refuses to delete MEMORY.md via the viewer', async () => {
		const projectPath = '/Users/me/Projects/Protect';
		await writeMemoryEntry(claude(projectPath), 'MEMORY.md', 'index');
		await expect(deleteMemoryEntry(claude(projectPath), 'MEMORY.md')).rejects.toThrow(
			/cannot be deleted/
		);
	});

	it('reports aggregate stats across all entries', async () => {
		const projectPath = '/Users/me/Projects/Stats';
		await writeMemoryEntry(claude(projectPath), 'a.md', 'a'.repeat(100));
		await writeMemoryEntry(claude(projectPath), 'b.md', 'b'.repeat(250));
		const result = await listMemoryEntries(claude(projectPath));
		expect(result.stats.fileCount).toBe(2);
		expect(result.stats.totalBytes).toBe(350);
		expect(result.stats.firstCreatedAt).toBeTruthy();
		expect(result.stats.lastModifiedAt).toBeTruthy();
	});
	describe('searchMemoryEntries', () => {
		const projectPath = '/Users/me/Projects/Search';

		beforeEach(async () => {
			await writeMemoryEntry(claude(projectPath), 'MEMORY.md', '- index line');
			await writeMemoryEntry(
				claude(projectPath),
				'project_widgets.md',
				'The widget pipeline runs nightly.'
			);
			await writeMemoryEntry(claude(projectPath), 'user_prefs.md', 'Prefers tabs over spaces.');
		});

		it('returns every entry for an empty query', async () => {
			const matches = await searchMemoryEntries(claude(projectPath), '   ');
			expect(matches.map((m) => m.name)).toEqual([
				'MEMORY.md',
				'project_widgets.md',
				'user_prefs.md',
			]);
		});

		it('matches on the filename', async () => {
			const matches = await searchMemoryEntries(claude(projectPath), 'PREFS');
			expect(matches.map((m) => m.name)).toEqual(['user_prefs.md']);
			expect(matches[0].matchedName).toBe(true);
		});

		it('matches on the body and reports the matching line', async () => {
			const matches = await searchMemoryEntries(claude(projectPath), 'nightly');
			expect(matches.map((m) => m.name)).toEqual(['project_widgets.md']);
			expect(matches[0].matchedName).toBe(false);
			expect(matches[0].snippet).toBe('The widget pipeline runs nightly.');
		});

		it('returns nothing when neither name nor body matches', async () => {
			const matches = await searchMemoryEntries(claude(projectPath), 'zzzznope');
			expect(matches).toEqual([]);
		});

		it('caps the snippet and keeps the pinned/alphabetical order', async () => {
			await writeMemoryEntry(claude(projectPath), 'aaa_long.md', `prefix ${'x'.repeat(400)}`);
			await writeMemoryEntry(claude(projectPath), 'MEMORY.md', 'prefix in the index');
			const matches = await searchMemoryEntries(claude(projectPath), 'prefix');
			expect(matches.map((m) => m.name)).toEqual(['MEMORY.md', 'aaa_long.md']);
			const long = matches.find((m) => m.name === 'aaa_long.md');
			expect(long?.snippet?.length).toBeLessThanOrEqual(121);
			expect(long?.snippet?.endsWith('\u2026')).toBe(true);
		});
	});
	describe('findOrphanMemories', () => {
		const projectPath = '/Users/me/Projects/Orphans';

		it('reports entries that nothing references', async () => {
			await writeMemoryEntry(
				claude(projectPath),
				'MEMORY.md',
				'- [Indexed](project_indexed.md) - hook'
			);
			await writeMemoryEntry(claude(projectPath), 'project_indexed.md', 'body');
			await writeMemoryEntry(claude(projectPath), 'project_lonely.md', 'body');

			const { orphans } = await findOrphanMemories(claude(projectPath));
			expect(orphans).toEqual(['project_lonely.md']);
		});

		it('never reports MEMORY.md, which nothing is expected to point at', async () => {
			await writeMemoryEntry(claude(projectPath), 'MEMORY.md', '# index');
			const { orphans } = await findOrphanMemories(claude(projectPath));
			expect(orphans).toEqual([]);
		});

		it('counts a wiki link by filename stem as a reference', async () => {
			await writeMemoryEntry(claude(projectPath), 'MEMORY.md', 'see [[a_note]]');
			await writeMemoryEntry(claude(projectPath), 'a_note.md', 'body');
			const { orphans } = await findOrphanMemories(claude(projectPath));
			expect(orphans).toEqual([]);
		});

		it('counts a wiki link by frontmatter name as a reference', async () => {
			// The memory instructions tell the agent to link by the `name:` slug,
			// which is often NOT the filename. A checker that only knew filenames
			// would report almost every entry as an orphan.
			await writeMemoryEntry(claude(projectPath), 'MEMORY.md', 'see [[the-slug]]');
			await writeMemoryEntry(claude(projectPath), 'a_note.md', '---\nname: the-slug\n---\n\nbody');
			const { orphans } = await findOrphanMemories(claude(projectPath));
			expect(orphans).toEqual([]);
		});

		it('treats hyphen and underscore spellings as the same target', async () => {
			// One character apart, invisible in rendered markdown, and the single
			// biggest source of silently-dead pointers in a real memory dir.
			await writeMemoryEntry(claude(projectPath), 'MEMORY.md', 'see [[project-my-note]]');
			await writeMemoryEntry(claude(projectPath), 'project_my_note.md', 'body');
			const { orphans, brokenLinks } = await findOrphanMemories(claude(projectPath));
			expect(orphans).toEqual([]);
			expect(brokenLinks).toEqual([]);
		});

		it('reports a link whose target does not exist', async () => {
			await writeMemoryEntry(claude(projectPath), 'MEMORY.md', 'see [[nope]]');
			const { brokenLinks } = await findOrphanMemories(claude(projectPath));
			expect(brokenLinks).toEqual([{ source: 'MEMORY.md', target: 'nope' }]);
		});

		it('does not let a self-link rescue an entry from being an orphan', async () => {
			await writeMemoryEntry(claude(projectPath), 'MEMORY.md', '# index');
			await writeMemoryEntry(claude(projectPath), 'a_note.md', 'I link to [[a_note]] only');
			const { orphans } = await findOrphanMemories(claude(projectPath));
			expect(orphans).toEqual(['a_note.md']);
		});
	});

	describe('Codex layout', () => {
		const seed = (rel: string, body: string) => {
			const full = path.join(tempHome, '.codex', 'memories', ...rel.split('/'));
			fs.mkdirSync(path.dirname(full), { recursive: true });
			fs.writeFileSync(full, body);
		};

		it('lives under CODEX_HOME/memories, shared by every project', () => {
			const layout = codex();
			expect(layout.directoryPath).toBe(path.join(tempHome, '.codex', 'memories'));
			expect(layout.scope).toBe('account');
			expect(layout.newEntryDir).toBe('extensions/ad_hoc/notes');
		});

		it('lists nested markdown by relative path, index first, skipping dot dirs', async () => {
			seed('MEMORY.md', '# index');
			seed('rollout_summaries/2026-10-01-run.md', 'run');
			seed('skills/release/SKILL.md', 'steps');
			seed('extensions/skysight/notes.txt', 'not markdown');
			seed('.git/HEAD.md', 'tooling, not a memory');

			const { entries, layout } = await listMemoryEntries(codex());
			expect(entries.map((e) => e.name)).toEqual([
				'MEMORY.md',
				'rollout_summaries/2026-10-01-run.md',
				'skills/release/SKILL.md',
			]);
			expect(layout.nested).toBe(true);
		});

		it('marks generated files and extension instructions as protected', async () => {
			seed('MEMORY.md', '# index');
			seed('memory_summary.md', 'summary');
			seed('extensions/ad_hoc/instructions.md', 'how to read notes');
			seed('extensions/ad_hoc/notes/mine.md', 'a note');

			const { entries } = await listMemoryEntries(codex());
			const protectedNames = entries.filter((e) => e.protected).map((e) => e.name);
			expect(protectedNames).toEqual([
				'MEMORY.md',
				'extensions/ad_hoc/instructions.md',
				'memory_summary.md',
			]);
			await expect(deleteMemoryEntry(codex(), 'memory_summary.md')).rejects.toThrow(
				/cannot be deleted/
			);
			await deleteMemoryEntry(codex(), 'extensions/ad_hoc/notes/mine.md');
		});

		it('creates a note in a directory that does not exist yet', async () => {
			await createMemoryEntry(codex(), 'extensions/ad_hoc/notes/new-note.md', '# Note');
			expect(await readMemoryEntry(codex(), 'extensions/ad_hoc/notes/new-note.md')).toBe('# Note');
		});

		it('refuses paths that climb out of the store or into dot dirs', async () => {
			await expect(writeMemoryEntry(codex(), 'skills/../../evil.md', 'x')).rejects.toThrow(
				/Unsafe/
			);
			await expect(writeMemoryEntry(codex(), '.git/evil.md', 'x')).rejects.toThrow(/Unsafe/);
			await expect(writeMemoryEntry(codex(), 'skills//evil.md', 'x')).rejects.toThrow(/Unsafe/);
		});

		it('reports no orphans, since its index names files in prose rather than links', async () => {
			seed('MEMORY.md', '- rollout_summaries/2026-10-01-run.md (cwd=/x)');
			seed('rollout_summaries/2026-10-01-run.md', 'run');
			expect(await findOrphanMemories(codex())).toEqual({ orphans: [], brokenLinks: [] });
		});
	});

	describe('Hermes layout', () => {
		const hermesHome = () => path.join(tempHome, '.hermes');
		const hermes = () =>
			memoryLayoutFor('hermes', { projectPath: '/ignored', accountDir: hermesHome() });
		const memoryFile = (name: string) => path.join(hermesHome(), 'memories', name);
		const seed = (name: string, body: string) => {
			fs.mkdirSync(path.dirname(memoryFile(name)), { recursive: true });
			fs.writeFileSync(memoryFile(name), body);
		};

		it('turns the Memory Viewer on for Hermes agents', () => {
			expect(getAgentCapabilities('hermes').supportsProjectMemory).toBe(true);
		});

		it('lives under <Hermes home>/memories, shared by every project, with no new entries', () => {
			const layout = hermes();
			expect(layout.directoryPath).toBe(path.join(hermesHome(), 'memories'));
			expect(layout.scope).toBe('account');
			expect(layout.nested).toBe(false);
			expect(layout.tracksLinks).toBe(false);
			expect(layout.allowsNewEntries).toBe(false);
		});

		it('lists both files, showing a missing USER.md as empty', async () => {
			seed('MEMORY.md', 'First note.\n§\nSecond note.');

			const { entries, stats, layout } = await listMemoryEntries(hermes());
			expect(entries.map((e) => e.name)).toEqual(['MEMORY.md', 'USER.md']);
			// 27 bytes: `§` is two bytes in UTF-8.
			expect(entries[0]).toMatchObject({ protected: true, size: 27 });
			expect(entries[0].missing).toBeUndefined();
			expect(entries[1]).toMatchObject({
				name: 'USER.md',
				missing: true,
				protected: true,
				size: 0,
			});
			// Only files on disk count toward the totals.
			expect(stats.fileCount).toBe(1);
			expect(layout.allowsNewEntries).toBe(false);
		});

		it('shows both files before Hermes has written any memory', async () => {
			const result = await listMemoryEntries(hermes());
			expect(result.exists).toBe(false);
			expect(result.entries.map((e) => [e.name, e.missing])).toEqual([
				['MEMORY.md', true],
				['USER.md', true],
			]);
		});

		it('reads a missing USER.md as empty and creates it on the first save', async () => {
			seed('MEMORY.md', 'note');
			expect(await readMemoryEntry(hermes(), 'USER.md')).toBe('');

			await writeMemoryEntry(hermes(), 'USER.md', 'Prefers tabs.');
			expect(fs.readFileSync(memoryFile('USER.md'), 'utf8')).toBe('Prefers tabs.');
			const { entries } = await listMemoryEntries(hermes());
			expect(entries.find((e) => e.name === 'USER.md')?.missing).toBeUndefined();
		});

		it('hides the lock and backup files Hermes keeps beside its memory', async () => {
			seed('MEMORY.md', 'note');
			seed('MEMORY.md.lock', '');
			seed('MEMORY.md.bak.1765000000', 'old');
			const { entries } = await listMemoryEntries(hermes());
			expect(entries.map((e) => e.name)).toEqual(['MEMORY.md', 'USER.md']);
		});

		it('refuses to delete either file or to create another one', async () => {
			seed('MEMORY.md', 'note');
			seed('USER.md', 'profile');
			await expect(deleteMemoryEntry(hermes(), 'MEMORY.md')).rejects.toThrow(/cannot be deleted/);
			await expect(deleteMemoryEntry(hermes(), 'USER.md')).rejects.toThrow(/cannot be deleted/);
			await expect(createMemoryEntry(hermes(), 'notes.md', 'x')).rejects.toThrow(
				/reads only its own memory files/
			);
			expect(fs.existsSync(memoryFile('notes.md'))).toBe(false);
		});

		it('replaces a file in one step, so Hermes never reads a half-written one', async () => {
			seed('MEMORY.md', 'old');
			const before = fs.statSync(memoryFile('MEMORY.md'), { bigint: true }).ino;

			await writeMemoryEntry(hermes(), 'MEMORY.md', 'new');

			expect(fs.readFileSync(memoryFile('MEMORY.md'), 'utf8')).toBe('new');
			// A rename puts a new file in place; an in-place write keeps the old one.
			expect(fs.statSync(memoryFile('MEMORY.md'), { bigint: true }).ino).not.toBe(before);
			// No temporary file is left behind.
			expect(fs.readdirSync(path.join(hermesHome(), 'memories'))).toEqual(['MEMORY.md']);
		});

		it('still writes other providers in place, keeping their creation dates', async () => {
			const projectPath = path.join(tempHome, 'project');
			await createMemoryEntry(claude(projectPath), 'note.md', 'old');
			const file = path.join(claude(projectPath).directoryPath, 'note.md');
			const before = fs.statSync(file, { bigint: true }).ino;
			await writeMemoryEntry(claude(projectPath), 'note.md', 'new');
			expect(fs.statSync(file, { bigint: true }).ino).toBe(before);
		});

		describe('a save Hermes wrote under', () => {
			afterEach(() => {
				vi.restoreAllMocks();
			});

			/** The conflict a refused save reports, or null when it saved. */
			const conflictOf = async (save: Promise<unknown>) => {
				try {
					await save;
					return null;
				} catch (err) {
					expect(err).toBeInstanceOf(MemoryWriteConflictError);
					return (err as MemoryWriteConflictError).conflict;
				}
			};

			it('saves a file that is unchanged since it was read, and returns the next version', async () => {
				seed('MEMORY.md', 'First note.');
				const { content, version } = await readMemoryEntryWithVersion(hermes(), 'MEMORY.md');
				expect(content).toBe('First note.');

				const next = await writeMemoryEntry(hermes(), 'MEMORY.md', 'Edited.', {
					expectedVersion: version,
				});

				expect(fs.readFileSync(memoryFile('MEMORY.md'), 'utf8')).toBe('Edited.');
				expect(next).toBe((await readMemoryEntryWithVersion(hermes(), 'MEMORY.md')).version);
				// The returned version is what the next save carries.
				await writeMemoryEntry(hermes(), 'MEMORY.md', 'Again.', { expectedVersion: next });
				expect(fs.readFileSync(memoryFile('MEMORY.md'), 'utf8')).toBe('Again.');
			});

			it('refuses a save over an entry Hermes added since, leaving the file as Hermes wrote it', async () => {
				seed('MEMORY.md', 'First note.');
				const { version } = await readMemoryEntryWithVersion(hermes(), 'MEMORY.md');
				// Hermes appends while the viewer has the file open.
				seed('MEMORY.md', 'First note.\n§\nSecond note.');

				expect(
					await conflictOf(
						writeMemoryEntry(hermes(), 'MEMORY.md', 'Edited.', { expectedVersion: version })
					)
				).toBe('changed-on-disk');
				expect(fs.readFileSync(memoryFile('MEMORY.md'), 'utf8')).toBe(
					'First note.\n§\nSecond note.'
				);
			});

			it('refuses a first save of USER.md once Hermes has created it', async () => {
				seed('MEMORY.md', 'note');
				const { version } = await readMemoryEntryWithVersion(hermes(), 'USER.md');
				expect(version).toBe(ABSENT_MEMORY_VERSION);
				seed('USER.md', 'Prefers spaces.');

				expect(
					await conflictOf(
						writeMemoryEntry(hermes(), 'USER.md', 'Prefers tabs.', { expectedVersion: version })
					)
				).toBe('changed-on-disk');
				expect(fs.readFileSync(memoryFile('USER.md'), 'utf8')).toBe('Prefers spaces.');
			});

			it('refuses a save while Hermes holds its lock, and saves past a lock left from an earlier write', async () => {
				seed('MEMORY.md', 'note');
				const { version } = await readMemoryEntryWithVersion(hermes(), 'MEMORY.md');
				// Taking the lock touches the lock file, as Hermes' fchmod does.
				seed('MEMORY.md.lock', '');

				expect(
					await conflictOf(
						writeMemoryEntry(hermes(), 'MEMORY.md', 'Edited.', { expectedVersion: version })
					)
				).toBe('agent-writing');
				expect(fs.readFileSync(memoryFile('MEMORY.md'), 'utf8')).toBe('note');

				// Hermes keeps the lock file after it lets go, so only a fresh one blocks.
				const now = Date.now();
				vi.spyOn(Date, 'now').mockReturnValue(now + PROVIDER_LOCK_ACTIVE_MS + 1000);
				await writeMemoryEntry(hermes(), 'MEMORY.md', 'Edited.', { expectedVersion: version });
				expect(fs.readFileSync(memoryFile('MEMORY.md'), 'utf8')).toBe('Edited.');
			});

			it('guards a Claude save the same way, without the rename', async () => {
				const projectPath = path.join(tempHome, 'project');
				await createMemoryEntry(claude(projectPath), 'note.md', 'old');
				const file = path.join(claude(projectPath).directoryPath, 'note.md');
				const { version } = await readMemoryEntryWithVersion(claude(projectPath), 'note.md');
				fs.writeFileSync(file, 'Claude rewrote it');

				expect(
					await conflictOf(
						writeMemoryEntry(claude(projectPath), 'note.md', 'mine', { expectedVersion: version })
					)
				).toBe('changed-on-disk');
				expect(fs.readFileSync(file, 'utf8')).toBe('Claude rewrote it');
			});

			it.skipIf(process.platform === 'win32')(
				'keeps the file mode a rename would reset',
				async () => {
					seed('MEMORY.md', 'private');
					fs.chmodSync(memoryFile('MEMORY.md'), 0o600);

					await writeMemoryEntry(hermes(), 'MEMORY.md', 'still private');

					expect(fs.statSync(memoryFile('MEMORY.md')).mode & 0o777).toBe(0o600);
					expect(fs.readFileSync(memoryFile('MEMORY.md'), 'utf8')).toBe('still private');
				}
			);

			it.skipIf(process.platform === 'win32')(
				'writes through a linked MEMORY.md instead of replacing the link',
				async () => {
					const real = path.join(tempHome, 'synced', 'MEMORY.md');
					fs.mkdirSync(path.dirname(real), { recursive: true });
					fs.writeFileSync(real, 'old');
					fs.mkdirSync(path.join(hermesHome(), 'memories'), { recursive: true });
					fs.symlinkSync(real, memoryFile('MEMORY.md'));

					await writeMemoryEntry(hermes(), 'MEMORY.md', 'new');

					expect(fs.lstatSync(memoryFile('MEMORY.md')).isSymbolicLink()).toBe(true);
					expect(fs.readFileSync(real, 'utf8')).toBe('new');
				}
			);
		});
	});
});

describe('shared memory link discovery', () => {
	it('resolves nested relative topics, skips web links, and retains missing-link evidence', () => {
		const result = analyzeMemoryLinks(
			new Map([
				[
					'memory/MEMORY.md',
					'[topic](nested/topic.md) [web](https://example.test/docs.md) [missing](absent.md)',
				],
				['memory/nested/topic.md', 'synthetic fact'],
			])
		);
		expect(result.referenced.has('memory/nested/topic.md')).toBe(true);
		expect(result.brokenLinks).toEqual([{ source: 'memory/MEMORY.md', target: 'absent.md' }]);
	});
});

describe('resolveProviderMemoryLayout', () => {
	let root: string;
	let account: string;
	let project: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-memory-resolve-'));
		account = path.join(root, 'account');
		project = path.join(root, 'project');
		fs.mkdirSync(account, { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	const noGit = async () => undefined;

	it('keys a Claude store by the project path when there is no repository', async () => {
		const layout = await resolveProviderMemoryLayout('claude-code', {
			projectPath: project,
			accountDir: account,
			readCommonDirectory: noGit,
		});
		expect(layout.directoryPath).toBe(resolveClaudeMemoryPath(project, account));
		expect(layout.scope).toBe('project');
	});

	it("keys a worktree's Claude store by its main checkout, as the Memory Viewer does", async () => {
		const main = path.join(root, 'main-checkout');
		const layout = await resolveProviderMemoryLayout('claude-code', {
			projectPath: project,
			accountDir: account,
			readCommonDirectory: async () => path.join(main, '.git'),
		});
		expect(layout.directoryPath).toBe(resolveClaudeMemoryPath(main, account));
		expect(layout.directoryPath).not.toBe(resolveClaudeMemoryPath(project, account));
	});

	it('honors autoMemoryDirectory from the account settings', async () => {
		const elsewhere = path.join(root, 'notes');
		fs.writeFileSync(
			path.join(account, 'settings.json'),
			JSON.stringify({ autoMemoryDirectory: elsewhere })
		);
		const layout = await resolveProviderMemoryLayout('claude-code', {
			projectPath: project,
			accountDir: account,
			readCommonDirectory: noGit,
		});
		expect(layout.directoryPath).toBe(path.resolve(elsewhere));
	});

	it('never asks git for a provider whose store is per account', async () => {
		const readCommonDirectory = vi.fn(noGit);
		const layout = await resolveProviderMemoryLayout('codex', {
			projectPath: project,
			accountDir: account,
			readCommonDirectory,
		});
		expect(layout.directoryPath).toBe(path.join(account, 'memories'));
		expect(layout.scope).toBe('account');
		expect(readCommonDirectory).not.toHaveBeenCalled();
	});

	it('refuses a provider with no store Maestro can read, with the same reason the viewer gives', async () => {
		await expect(
			resolveProviderMemoryLayout('opencode', {
				projectPath: project,
				accountDir: account,
				readCommonDirectory: noGit,
			})
		).rejects.toThrow('Memory viewer is not supported for agent "opencode"');
	});
});
