/**
 * Integration tests for the worktree-checkpoint git mechanism.
 *
 * These run against a REAL temporary git repository rather than a mocked
 * `execFile`. That is the point: every claim this feature makes is a claim
 * about git's exact behaviour - that a scratch index leaves the real one
 * untouched, that `read-tree --reset -u` plus `clean` reproduces a tree, that
 * restoring puts an untracked file back untracked rather than staged. A mock
 * would assert the argv we chose, which is the part we already know; it would
 * not catch choosing the wrong argv, which is the only failure that matters.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../main/utils/remote-git', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../main/utils/remote-git')>();
	return {
		...actual,
		execGit: vi.fn(actual.execGit),
		execShellRemote: vi.fn(actual.execShellRemote),
	};
});

import { execGit, execShellRemote } from '../../../main/utils/remote-git';
import type { SshRemoteConfig } from '../../../shared/types';
import {
	createCheckpoint,
	deleteCheckpoint,
	getCheckpoint,
	listCheckpoints,
	restoreCheckpoint as restoreWithBlocker,
	type CheckpointTarget,
	type RestoreBlocker,
} from '../../../main/git/checkpoints';

/** A restore with nothing else working in the tree, unless the test says so. */
const restoreCheckpoint = (
	target: CheckpointTarget,
	id: string,
	blocker: RestoreBlocker = async () => null
) => restoreWithBlocker(target, id, blocker);

let repo: string;

function git(...args: string[]): string {
	return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

function write(relative: string, contents: string): void {
	const target = path.join(repo, relative);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, contents);
}

function read(relative: string): string {
	return fs.readFileSync(path.join(repo, relative), 'utf8');
}

function exists(relative: string): boolean {
	return fs.existsSync(path.join(repo, relative));
}

/** `git status --porcelain` as a set, so assertions don't depend on git's ordering. */
function status(): string[] {
	return git('status', '--porcelain')
		.split('\n')
		.map((line) => line.trimEnd())
		.filter(Boolean)
		.sort();
}

beforeEach(() => {
	repo = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-ckpt-'));
	git('init', '--initial-branch=main', '.');
	git('config', 'user.email', 'test@example.com');
	git('config', 'user.name', 'Test');
	// Git for Windows defaults `core.autocrlf` to true, which rewrites LF to CRLF
	// on checkout - so a restore correctly round-tripping content through git
	// would still fail a byte-exact assertion, on Windows only. Pinning it here
	// keeps these tests asserting what they mean to (the content came back)
	// rather than the platform's line-ending policy. Note this is a property of
	// the TEST fixture, not of checkpoints: a checkpoint normalizes line endings
	// exactly as an ordinary commit does, which is the behaviour we want.
	git('config', 'core.autocrlf', 'false');
	// Deliberately NOT set as a global: an environment with no committer identity
	// is exactly the case createCheckpoint's explicit GIT_AUTHOR_* env covers.
	write('tracked.txt', 'original\n');
	write('.gitignore', 'ignored.txt\n');
	git('add', '.');
	git('commit', '-m', 'init');
});

afterEach(() => {
	fs.rmSync(repo, { recursive: true, force: true });
});

describe('createCheckpoint', () => {
	it('captures staged, unstaged, and untracked files', async () => {
		write('tracked.txt', 'modified\n');
		write('untracked.txt', 'new file\n');
		write('staged.txt', 'staged\n');
		git('add', 'staged.txt');

		const result = await createCheckpoint({ cwd: repo }, { label: 'snapshot' });
		expect(result.success).toBe(true);

		const files = git('ls-tree', '-r', '--name-only', result.checkpoint!.treeSha)
			.split('\n')
			.filter(Boolean)
			.sort();
		expect(files).toEqual(['.gitignore', 'staged.txt', 'tracked.txt', 'untracked.txt']);
	});

	it('excludes ignored files by default', async () => {
		write('ignored.txt', 'secret\n');
		const result = await createCheckpoint({ cwd: repo });
		const files = git('ls-tree', '-r', '--name-only', result.checkpoint!.treeSha);
		expect(files).not.toContain('ignored.txt');
		expect(result.checkpoint!.includesIgnored).toBe(false);
	});

	it('captures ignored files when asked', async () => {
		write('ignored.txt', 'secret\n');
		const result = await createCheckpoint({ cwd: repo }, { includeIgnored: true });
		const files = git('ls-tree', '-r', '--name-only', result.checkpoint!.treeSha);
		expect(files).toContain('ignored.txt');
		expect(result.checkpoint!.includesIgnored).toBe(true);
	});

	it('leaves the real index untouched', async () => {
		// The reason the scratch index exists. A checkpoint is meant to be taken
		// while an agent is mid-edit, and `git add -A` against the real index
		// would silently stage that agent's in-progress work.
		write('tracked.txt', 'modified\n');
		write('untracked.txt', 'new\n');
		const before = status();

		await createCheckpoint({ cwd: repo });

		expect(status()).toEqual(before);
	});

	it('leaves HEAD and the branch where they were', async () => {
		const headBefore = git('rev-parse', 'HEAD').trim();
		await createCheckpoint({ cwd: repo });
		expect(git('rev-parse', 'HEAD').trim()).toBe(headBefore);
		expect(git('rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
	});

	it('anchors the commit under refs/maestro/checkpoints so gc cannot collect it', async () => {
		const result = await createCheckpoint({ cwd: repo });
		const ref = `refs/maestro/checkpoints/${result.checkpoint!.id}`;
		expect(git('rev-parse', ref).trim()).toBe(result.checkpoint!.commitSha);
	});

	it('keeps the staging tree reachable from the checkpoint ref', async () => {
		// The staged-only tree is named in the commit message, which `git gc`
		// does not read. It has to be reachable through the ref itself.
		write('staged-only.txt', 'staged\n');
		git('add', 'staged-only.txt');
		write('staged-only.txt', 'edited after staging\n');

		const created = await createCheckpoint({ cwd: repo });
		const ref = `refs/maestro/checkpoints/${created.checkpoint!.id}`;

		expect(git('rev-parse', `${ref}^2^{tree}`).trim()).toBe(created.checkpoint!.indexTreeSha);
		expect(git('show', `${ref}^2:staged-only.txt`)).toBe('staged\n');
	});

	it('captures a file force-added past .gitignore without includeIgnored', async () => {
		// Tracked in the index, absent from HEAD, and matched by .gitignore.
		// Seeding the snapshot from HEAD would skip it, and a restore would
		// then delete it.
		write('ignored.txt', 'force-added\n');
		git('add', '-f', 'ignored.txt');
		const created = await createCheckpoint({ cwd: repo });

		write('ignored.txt', 'changed later\n');
		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

		expect(result.success).toBe(true);
		expect(read('ignored.txt')).toBe('force-added\n');
		expect(status()).toEqual(['A  ignored.txt']);
	});

	it('succeeds on a clean tree', async () => {
		// "Nothing has changed yet" is the state most worth returning to, and the
		// Auto Run hook takes its first checkpoint from exactly here.
		const result = await createCheckpoint({ cwd: repo });
		expect(result.success).toBe(true);
	});

	it('leaves no scratch index behind', async () => {
		await createCheckpoint({ cwd: repo });
		const gitDir = git('rev-parse', '--absolute-git-dir').trim();
		const leftovers = fs
			.readdirSync(gitDir)
			.filter((name) => name.startsWith('maestro-checkpoint-'));
		expect(leftovers).toEqual([]);
	});

	it('records the branch it was taken on', async () => {
		git('checkout', '-q', '-b', 'feature/x');
		const result = await createCheckpoint({ cwd: repo });
		expect(result.checkpoint!.branch).toBe('feature/x');
	});

	it('works from a subdirectory, capturing the whole tree', async () => {
		// `git add -A -- .` is cwd-relative, so a terminal-mode agent that has
		// cd'd into a subdirectory would otherwise snapshot only that subtree and
		// report it as a whole-tree checkpoint.
		write('sub/nested.txt', 'nested\n');
		write('untracked.txt', 'top level\n');
		const result = await createCheckpoint({ cwd: path.join(repo, 'sub') });

		const files = git('ls-tree', '-r', '--name-only', result.checkpoint!.treeSha);
		expect(files).toContain('untracked.txt');
		expect(files).toContain('sub/nested.txt');
	});

	it('reports a conflicted index instead of writing a broken checkpoint', async () => {
		git('checkout', '-q', '-b', 'other');
		write('tracked.txt', 'theirs\n');
		git('commit', '-qam', 'theirs');
		git('checkout', '-q', 'main');
		write('tracked.txt', 'ours\n');
		git('commit', '-qam', 'ours');
		try {
			git('merge', 'other');
		} catch {
			// Expected: this is how the unmerged index gets created.
		}

		const result = await createCheckpoint({ cwd: repo });
		expect(result.success).toBe(false);
		// The message has to name the repo state, not "write-tree failed", or the
		// user goes looking for a Maestro bug.
		expect(result.error).toMatch(/merge or rebase/i);
	});
});

describe('finding the right repository', () => {
	it('ignores GIT_DIR and GIT_WORK_TREE inherited from the process that started Maestro', async () => {
		const other = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-ckpt-other-'));
		try {
			execFileSync('git', ['init', '-q', '.'], { cwd: other });
			vi.stubEnv('GIT_DIR', path.join(other, '.git'));
			vi.stubEnv('GIT_WORK_TREE', other);
			vi.stubEnv('GIT_INDEX_FILE', path.join(other, '.git', 'index'));
			write('tracked.txt', 'edited\n');

			const created = await createCheckpoint({ cwd: repo });
			const listed = await listCheckpoints({ cwd: repo });
			vi.unstubAllEnvs();

			expect(listed.checkpoints.map((c) => c.id)).toEqual([created.checkpoint!.id]);
			expect(git('show', `${created.checkpoint!.treeSha}:tracked.txt`)).toBe('edited\n');
		} finally {
			vi.unstubAllEnvs();
			fs.rmSync(other, { recursive: true, force: true });
		}
	});

	// Windows allows neither a trailing space nor a backslash in a directory name.
	it.skipIf(process.platform === 'win32')(
		'works in a directory whose name ends in a space',
		async () => {
			const spaced = path.join(repo, 'project ');
			git('worktree', 'add', '-q', '--detach', spaced);
			fs.writeFileSync(path.join(spaced, 'tracked.txt'), 'saved\n');

			const created = await createCheckpoint({ cwd: spaced });
			expect(created.error).toBeUndefined();
			fs.writeFileSync(path.join(spaced, 'tracked.txt'), 'later\n');
			const result = await restoreCheckpoint({ cwd: spaced }, created.checkpoint!.id);

			expect(result.success).toBe(true);
			expect(fs.readFileSync(path.join(spaced, 'tracked.txt'), 'utf8')).toBe('saved\n');
		}
	);

	it.skipIf(process.platform === 'win32')(
		'does not offer the checkpoints of `a/b` in a worktree named `a\\b`',
		async () => {
			git('worktree', 'add', '-q', '--detach', path.join(repo, 'wt/a/b'));
			git('worktree', 'add', '-q', '--detach', path.join(repo, 'wt/a\\b'));
			await createCheckpoint({ cwd: path.join(repo, 'wt/a/b') });

			const listed = await listCheckpoints({ cwd: path.join(repo, 'wt/a\\b') });

			expect(listed).toEqual({ success: true, checkpoints: [] });
		}
	);
});

describe('listCheckpoints', () => {
	it('returns an empty list for a repo with no checkpoints', async () => {
		const result = await listCheckpoints({ cwd: repo });
		expect(result.success).toBe(true);
		expect(result.checkpoints).toEqual([]);
	});

	it('returns checkpoints newest first', async () => {
		const first = await createCheckpoint({ cwd: repo }, { label: 'first' });
		const second = await createCheckpoint({ cwd: repo }, { label: 'second' });

		const result = await listCheckpoints({ cwd: repo });
		expect(result.checkpoints.map((c) => c.id)).toEqual([
			second.checkpoint!.id,
			first.checkpoint!.id,
		]);
	});

	it('round-trips the label and origin through the commit', async () => {
		await createCheckpoint({ cwd: repo }, { label: 'before the refactor', origin: 'auto-run' });
		const [checkpoint] = (await listCheckpoints({ cwd: repo })).checkpoints;
		expect(checkpoint.label).toBe('before the refactor');
		expect(checkpoint.origin).toBe('auto-run');
	});

	it('ignores an unrelated ref parked in the namespace', async () => {
		// The namespace is plain git, so anything can write there. One unreadable
		// ref must not take down the whole listing.
		git('update-ref', 'refs/maestro/checkpoints/bogus', git('rev-parse', 'HEAD').trim());
		await createCheckpoint({ cwd: repo }, { label: 'real' });

		const result = await listCheckpoints({ cwd: repo });
		expect(result.checkpoints.map((c) => c.label)).toEqual(['real']);
	});
});

describe('restoreCheckpoint', () => {
	it('reproduces the exact working tree, down to staged vs untracked', async () => {
		write('tracked.txt', 'modified\n');
		write('untracked.txt', 'new file\n');
		write('staged.txt', 'staged\n');
		git('add', 'staged.txt');
		const before = status();

		const created = await createCheckpoint({ cwd: repo }, { label: 'good state' });

		// Diverge: change everything, add a file, delete another.
		write('tracked.txt', 'AGENT WENT WRONG\n');
		fs.rmSync(path.join(repo, 'untracked.txt'));
		write('garbage.txt', 'junk\n');
		git('add', '-A');

		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);
		expect(result.success).toBe(true);

		expect(read('tracked.txt')).toBe('modified\n');
		expect(read('untracked.txt')).toBe('new file\n');
		expect(exists('garbage.txt')).toBe(false);
		// The important half: `untracked.txt` comes back UNTRACKED, not staged.
		// Restoring only the snapshot tree would have staged it, because
		// everything in a tree is by definition tracked.
		expect(status()).toEqual(before);
	});

	it('leaves the branch and commit history alone', async () => {
		const created = await createCheckpoint({ cwd: repo });
		write('tracked.txt', 'later work\n');
		git('commit', '-qam', 'later commit');
		const headAfterCommit = git('rev-parse', 'HEAD').trim();

		await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

		// A checkpoint restores a TREE. Rewinding the branch too would turn "undo
		// my uncommitted edits" into "throw away my commits".
		expect(git('rev-parse', 'HEAD').trim()).toBe(headAfterCommit);
		expect(git('rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
	});

	it('takes a safety checkpoint first, so the restore itself is undoable', async () => {
		const created = await createCheckpoint({ cwd: repo }, { label: 'old' });
		write('tracked.txt', 'work I did not mean to discard\n');

		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);
		expect(result.safetyCheckpoint).toBeDefined();
		expect(result.safetyCheckpoint!.origin).toBe('pre-restore');
		expect(read('tracked.txt')).toBe('original\n');

		// Undo the restore.
		await restoreCheckpoint({ cwd: repo }, result.safetyCheckpoint!.id);
		expect(read('tracked.txt')).toBe('work I did not mean to discard\n');
	});

	it('keeps a nested repository created after the checkpoint, and says so', async () => {
		// The checkpoint (and the safety checkpoint) can only record a nested
		// repository as a gitlink, never its files or history, so deleting it
		// would be the one restore step nothing could undo. It stays, and the
		// result names it rather than claiming an exact match.
		const created = await createCheckpoint({ cwd: repo });
		const nested = path.join(repo, 'nested-lib');
		fs.mkdirSync(nested, { recursive: true });
		// A cloned repo, so it has a commit checked out: git refuses to record an
		// embedded repository with none, and the safety checkpoint needs to.
		const nestedGit = (...args: string[]) => execFileSync('git', args, { cwd: nested });
		nestedGit('init', '-q', '.');
		fs.writeFileSync(path.join(nested, 'own.txt'), 'nested work\n');
		nestedGit('add', '.');
		nestedGit('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'nested');
		write('stray.txt', 'plain untracked file\n');

		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

		expect(result.success).toBe(true);
		expect(exists('stray.txt')).toBe(false);
		expect(exists('nested-lib/own.txt')).toBe(true);
		expect(result.keptNestedRepositories).toEqual(['nested-lib']);
	});

	describe('a nested repository the checkpoint would write over', () => {
		/** A repository with a commit and an uncommitted edit, which no checkpoint can hold. */
		function nestedRepo(relative: string): void {
			const dir = path.join(repo, relative);
			fs.mkdirSync(dir, { recursive: true });
			const nestedGit = (...args: string[]) => execFileSync('git', args, { cwd: dir });
			nestedGit('init', '-q', '.');
			write(`${relative}/own.txt`, 'committed\n');
			nestedGit('add', '.');
			nestedGit('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'nested');
			write(`${relative}/own.txt`, 'uncommitted\n');
		}

		it.each([
			['a file at its path', 'slot', 'slot'],
			['a file inside it', 'slot/own.txt', 'slot'],
			['a file where its parent directory is', 'slot', 'slot/deep'],
		])('refuses when the checkpoint has %s, and changes nothing', async (_case, saved, nested) => {
			write(saved, 'from the checkpoint\n');
			const created = await createCheckpoint({ cwd: repo });
			fs.rmSync(path.join(repo, 'slot'), { recursive: true });
			nestedRepo(nested);
			write('stray.txt', 'untracked\n');
			const before = status();

			const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

			expect(result.success).toBe(false);
			expect(result.error).toContain(`is now: ${nested}.`);
			expect(read(`${nested}/own.txt`)).toBe('uncommitted\n');
			expect(exists(`${nested}/.git`)).toBe(true);
			expect(status()).toEqual(before);
			// With no safety checkpoint reported, the caller knows nothing was touched.
			expect(result.safetyCheckpoint).toBeUndefined();
			const { checkpoints } = await listCheckpoints({ cwd: repo });
			expect(checkpoints.map((c) => c.id)).toEqual([created.checkpoint!.id]);
		});

		it.each(['slot', 'slot/deep'])(
			'refuses when %s is ignored and took the place of a tracked file',
			async (nested) => {
				write('slot', 'from the checkpoint\n');
				git('add', 'slot');
				git('commit', '-qm', 'track slot');
				const created = await createCheckpoint({ cwd: repo });
				fs.rmSync(path.join(repo, 'slot'));
				nestedRepo(nested);
				write('.gitignore', '/slot/\n');

				const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

				expect(result.success).toBe(false);
				expect(result.error).toContain(`is now: ${nested}.`);
				expect(read(`${nested}/own.txt`)).toBe('uncommitted\n');
			}
		);

		it('refuses when the nested repository has no commit to record', async () => {
			write('slot', 'from the checkpoint\n');
			git('add', 'slot');
			git('commit', '-qm', 'track slot');
			const created = await createCheckpoint({ cwd: repo });
			fs.rmSync(path.join(repo, 'slot'));
			write('slot/own.txt', 'uncommitted\n');
			execFileSync('git', ['init', '-q', '.'], { cwd: path.join(repo, 'slot') });
			write('.gitignore', '/slot/\n');

			const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

			expect(result.success).toBe(false);
			expect(result.safetyCheckpoint).toBeUndefined();
			expect(read('slot/own.txt')).toBe('uncommitted\n');
			expect(exists('slot/.git')).toBe(true);
		});

		it('refuses when only letter case differs on a filesystem that ignores case', async () => {
			write('Slot', 'from the checkpoint\n');
			const created = await createCheckpoint({ cwd: repo });
			fs.rmSync(path.join(repo, 'Slot'));
			nestedRepo('slot');
			// The setting `git init` writes on macOS and Windows.
			git('config', 'core.ignorecase', 'true');

			const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

			expect(result.success).toBe(false);
			expect(read('slot/own.txt')).toBe('uncommitted\n');
		});
	});

	describe('submodules', () => {
		let library: string;
		const addSubmodule = () => {
			git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library, 'lib');
			git('commit', '-qm', 'add submodule');
		};

		beforeEach(() => {
			library = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-ckpt-lib-'));
			const libraryGit = (...args: string[]) => execFileSync('git', args, { cwd: library });
			libraryGit('init', '-q', '.');
			fs.writeFileSync(path.join(library, 'own.txt'), 'committed\n');
			libraryGit('add', '.');
			libraryGit('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'lib');
		});

		afterEach(() => {
			fs.rmSync(library, { recursive: true, force: true });
		});

		it('leaves edits inside one alone even with submodule.recurse on', async () => {
			addSubmodule();
			const created = await createCheckpoint({ cwd: repo });
			write('lib/own.txt', 'uncommitted\n');
			git('config', 'submodule.recurse', 'true');

			const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

			expect(result.success).toBe(true);
			expect(read('lib/own.txt')).toBe('uncommitted\n');
			expect(result.keptNestedRepositories).toBeUndefined();
		});

		it('refuses to put a file back over one', async () => {
			write('lib', 'from the checkpoint\n');
			const created = await createCheckpoint({ cwd: repo });
			fs.rmSync(path.join(repo, 'lib'));
			addSubmodule();
			write('lib/own.txt', 'uncommitted\n');

			const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

			expect(result.success).toBe(false);
			expect(read('lib/own.txt')).toBe('uncommitted\n');
		});

		it('keeps and names one added after the checkpoint', async () => {
			const created = await createCheckpoint({ cwd: repo });
			addSubmodule();
			write('lib/own.txt', 'uncommitted\n');

			const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

			expect(result.success).toBe(true);
			expect(read('lib/own.txt')).toBe('uncommitted\n');
			expect(result.keptNestedRepositories).toEqual(['lib']);
		});
	});

	it('reports no kept nested repositories for an ordinary restore', async () => {
		const created = await createCheckpoint({ cwd: repo });
		write('stray.txt', 'plain untracked file\n');
		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);
		expect(result.keptNestedRepositories).toBeUndefined();
	});

	it('does not delete ignored files when the checkpoint did not capture them', async () => {
		// The dangerous case. `git clean -fdx` here would wipe a .env and
		// node_modules the snapshot never held and cannot put back.
		const created = await createCheckpoint({ cwd: repo });
		write('ignored.txt', 'local secret\n');

		await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

		expect(exists('ignored.txt')).toBe(true);
		expect(read('ignored.txt')).toBe('local secret\n');
	});

	it('restores ignored files when the checkpoint captured them', async () => {
		write('ignored.txt', 'original secret\n');
		const created = await createCheckpoint({ cwd: repo }, { includeIgnored: true });

		write('ignored.txt', 'clobbered\n');
		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

		expect(result.success).toBe(true);
		expect(read('ignored.txt')).toBe('original secret\n');
		// And it must land back as ignored, not as a tracked file the user now
		// has to un-stage.
		expect(status()).toEqual([]);
	});

	it('keeps a file ignored before the restore even when the old .gitignore does not ignore it', async () => {
		// Restoring brings back the checkpoint's `.gitignore`. A file only the
		// NEWER rules ignore would look like an ordinary new file to `clean -fd`,
		// and the safety checkpoint (which skips ignored files) could not bring
		// it back.
		const created = await createCheckpoint({ cwd: repo });
		write('.gitignore', 'ignored.txt\nlocal.txt\nlocal-dir/\n');
		write('local.txt', 'machine-only state\n');
		write('local-dir/cache.db', 'cache\n');
		write('stray.txt', 'plain new file\n');

		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

		expect(result.success).toBe(true);
		expect(read('.gitignore')).toBe('ignored.txt\n');
		expect(read('local.txt')).toBe('machine-only state\n');
		expect(read('local-dir/cache.db')).toBe('cache\n');
		expect(exists('stray.txt')).toBe(false);
	});

	it('saves an ignored file the restore overwrites in the safety checkpoint', async () => {
		write('notes.txt', 'from the checkpoint\n');
		const created = await createCheckpoint({ cwd: repo });
		// Later the file becomes ignored and gets new contents. The restore puts
		// the old contents back, so the new ones must be in the safety checkpoint.
		write('.gitignore', 'ignored.txt\nnotes.txt\n');
		write('notes.txt', 'written after the checkpoint\n');

		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

		expect(result.success).toBe(true);
		expect(read('notes.txt')).toBe('from the checkpoint\n');
		const safetyRef = `refs/maestro/checkpoints/${result.safetyCheckpoint!.id}`;
		expect(git('show', `${safetyRef}:notes.txt`)).toBe('written after the checkpoint\n');
	});

	it('saves an ignored file that differs only in letter case from the one it overwrites', async () => {
		write('Notes.txt', 'from the checkpoint\n');
		const created = await createCheckpoint({ cwd: repo });
		fs.rmSync(path.join(repo, 'Notes.txt'));
		write('.gitignore', 'ignored.txt\nnotes.txt\n');
		write('notes.txt', 'written after the checkpoint\n');
		// The setting `git init` writes on macOS and Windows.
		git('config', 'core.ignorecase', 'true');

		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

		expect(result.success).toBe(true);
		const safetyRef = `refs/maestro/checkpoints/${result.safetyCheckpoint!.id}`;
		expect(git('show', `${safetyRef}:notes.txt`)).toBe('written after the checkpoint\n');
	});

	it('refuses a checkpoint whose staging tree is gone, before changing anything', async () => {
		// Staged contents differ from the working tree, so the staging tree is a
		// different object from the full tree. Otherwise the rewrite below would
		// hit the commit's `tree` header and only test the full-tree check.
		write('tracked.txt', 'staged\n');
		git('add', 'tracked.txt');
		write('tracked.txt', 'unstaged\n');
		const created = await createCheckpoint({ cwd: repo });
		const { treeSha, indexTreeSha } = created.checkpoint!;
		expect(indexTreeSha).not.toBe(treeSha);
		const ref = `refs/maestro/checkpoints/${created.checkpoint!.id}`;
		// Rewrite the checkpoint commit so its message names a staging tree git
		// does not have - what an older checkpoint looks like after `gc`.
		const missing = 'f'.repeat(40);
		const original = git('cat-file', 'commit', ref);
		const body = original.replace(
			`Maestro-Checkpoint-Index-Tree: ${indexTreeSha}`,
			`Maestro-Checkpoint-Index-Tree: ${missing}`
		);
		expect(body).not.toBe(original);
		expect(body).toContain(`tree ${treeSha}`);
		const forged = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
			cwd: repo,
			input: body,
			encoding: 'utf8',
		}).trim();
		git('update-ref', ref, forged);
		write('tracked.txt', 'work in progress\n');

		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

		expect(result.success).toBe(false);
		expect(result.error).toContain('incomplete');
		expect(result.safetyCheckpoint).toBeUndefined();
		expect(read('tracked.txt')).toBe('work in progress\n');
	});

	it('saves a wholly ignored directory that took the place of a tracked file', async () => {
		// The index still has the file `cache`, and git leaves an ignored directory
		// of the same name out of its listing.
		write('cache', 'from the checkpoint\n');
		git('add', 'cache');
		git('commit', '-qm', 'track cache');
		const created = await createCheckpoint({ cwd: repo });
		fs.rmSync(path.join(repo, 'cache'));
		write('cache/state.txt', 'written after the checkpoint\n');
		write('.gitignore', '/cache/\n');

		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

		expect(result.success).toBe(true);
		expect(read('cache')).toBe('from the checkpoint\n');
		await restoreCheckpoint({ cwd: repo }, result.safetyCheckpoint!.id);
		expect(read('cache/state.txt')).toBe('written after the checkpoint\n');
	});

	it('saves an ignored file inside a directory the restore replaces with a file', async () => {
		write('cache', 'a file in the checkpoint\n');
		const created = await createCheckpoint({ cwd: repo });
		// Later `cache` becomes a directory holding an ignored file next to an
		// ordinary one, so git lists the ignored file on its own, not `cache/`.
		fs.rmSync(path.join(repo, 'cache'));
		write('.gitignore', 'ignored.txt\n*.env\n');
		write('cache/private.env', 'secret\n');
		write('cache/notes.txt', 'notes\n');

		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

		expect(result.success).toBe(true);
		expect(read('cache')).toBe('a file in the checkpoint\n');
		const safetyRef = `refs/maestro/checkpoints/${result.safetyCheckpoint!.id}`;
		expect(git('show', `${safetyRef}:cache/private.env`)).toBe('secret\n');
		expect(git('show', `${safetyRef}:cache/notes.txt`)).toBe('notes\n');
	});

	it('runs overlapping restores of the same tree one after the other', async () => {
		write('tracked.txt', 'state A\n');
		const a = await createCheckpoint({ cwd: repo }, { label: 'A' });
		write('tracked.txt', 'state B\n');
		write('only-in-b.txt', 'b\n');
		const b = await createCheckpoint({ cwd: repo }, { label: 'B' });
		write('tracked.txt', 'state C\n');

		const [first, second] = await Promise.all([
			restoreCheckpoint({ cwd: repo }, a.checkpoint!.id),
			restoreCheckpoint({ cwd: repo }, b.checkpoint!.id),
		]);

		expect(first.success).toBe(true);
		expect(second.success).toBe(true);
		// Either may take the lock first. Whichever ran last must have found the
		// other's finished tree: its safety checkpoint holds that whole state,
		// never a half-reset index, and the tree on disk is its own target.
		const finalState = read('tracked.txt');
		const [last, other] = finalState === 'state B\n' ? [second, 'state A\n'] : [first, 'state B\n'];
		expect(['state A\n', 'state B\n']).toContain(finalState);
		expect(exists('only-in-b.txt')).toBe(finalState === 'state B\n');
		const safetyRef = `refs/maestro/checkpoints/${last.safetyCheckpoint!.id}`;
		expect(git('show', `${safetyRef}:tracked.txt`)).toBe(other);
		expect(status()).toEqual(
			finalState === 'state B\n' ? [' M tracked.txt', '?? only-in-b.txt'] : [' M tracked.txt']
		);
	});

	it('works from a subdirectory', async () => {
		// `git clean` is cwd-relative too: restoring from `sub/` would leave every
		// file added outside it in place, and report a complete restore.
		const created = await createCheckpoint({ cwd: repo });
		write('sub/keep.txt', 'placeholder\n');
		write('top-level-garbage.txt', 'junk\n');

		await restoreCheckpoint({ cwd: path.join(repo, 'sub') }, created.checkpoint!.id);

		expect(exists('top-level-garbage.txt')).toBe(false);
	});

	it('refuses an unknown id', async () => {
		const result = await restoreCheckpoint({ cwd: repo }, '20260101T000000Z-nope12');
		expect(result.success).toBe(false);
		expect(result.error).toMatch(/not found/i);
	});

	it('refuses an id that is not a legal ref segment', async () => {
		const result = await restoreCheckpoint({ cwd: repo }, '../../../etc/passwd');
		expect(result.success).toBe(false);
		expect(result.error).toMatch(/invalid/i);
	});
});

describe('files marked with git add -N', () => {
	it('come back marked, with their contents, and staged files stay staged', async () => {
		write('marked.txt', 'marked\n');
		write('dir/odd [name].txt', 'odd\n');
		git('add', '-N', '.');
		write('staged.txt', 'staged\n');
		git('add', 'staged.txt');
		write('untracked.txt', 'untracked\n');
		const before = status();
		expect(before).toContain(' A marked.txt');

		const created = await createCheckpoint({ cwd: repo });
		git('reset', '--hard');
		git('clean', '-fd');
		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

		expect(result.success).toBe(true);
		expect(status()).toEqual(before);
		expect(read('dir/odd [name].txt')).toBe('odd\n');
	});

	it('survive git gc, and more of them than one command line can name', async () => {
		const names = Array.from({ length: 300 }, (_, i) => `${'n'.repeat(80)}-${i}.txt`);
		for (const name of names) write(name, `${name}\n`);
		git('add', '-N', '.');
		const before = status();

		const created = await createCheckpoint({ cwd: repo });
		git('reset', '--hard');
		git('clean', '-fd');
		git('gc', '--prune=now', '--quiet');
		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);

		expect(result.success).toBe(true);
		expect(status()).toEqual(before);
	});
});

describe('an ignored file marked with git add -N', () => {
	it('comes back when the restore that removed it is undone', async () => {
		const created = await createCheckpoint({ cwd: repo });
		write('ignored.txt', 'mine\n');
		git('add', '-N', '-f', 'ignored.txt');
		const before = status();

		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);
		expect(result.success).toBe(true);
		const undo = await restoreCheckpoint({ cwd: repo }, result.safetyCheckpoint!.id);

		expect(undo.success).toBe(true);
		expect(read('ignored.txt')).toBe('mine\n');
		expect(status()).toEqual(before);
	});
});

describe('files whose changes git was told to overlook', () => {
	/** The staging area with its marks: `h` is assume-unchanged, `S` skip-worktree. */
	const index = () => git('ls-files', '-v', '-s');

	describe.each(['--assume-unchanged', '--skip-worktree'])('%s', (mark) => {
		it.each([
			['edited on disk', 'local edit\n'],
			['already as the checkpoint has it', 'original\n'],
		])('restores one that is %s, and the undo brings everything back', async (_when, onDisk) => {
			const created = await createCheckpoint({ cwd: repo });
			write('tracked.txt', 'committed later\n');
			git('commit', '-am', 'later');
			git('update-index', mark, 'tracked.txt');
			write('tracked.txt', onDisk);
			write('untracked.txt', 'untracked\n');
			const before = index();

			const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);
			expect(result).toMatchObject({ success: true });
			expect(read('tracked.txt')).toBe('original\n');
			expect(index()).toMatch(mark === '--skip-worktree' ? /^S .*tracked/m : /^h .*tracked/m);

			const undo = await restoreCheckpoint({ cwd: repo }, result.safetyCheckpoint!.id);
			expect(undo).toMatchObject({ success: true });
			expect(read('tracked.txt')).toBe(onDisk);
			expect(read('untracked.txt')).toBe('untracked\n');
			expect(index()).toBe(before);
		});

		it('removes one the checkpoint does not have, and the undo brings it back', async () => {
			const created = await createCheckpoint({ cwd: repo });
			write('later.txt', 'later\n');
			git('add', 'later.txt');
			git('update-index', mark, 'later.txt');
			write('later.txt', 'local edit\n');

			const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);
			expect(result).toMatchObject({ success: true });
			expect(exists('later.txt')).toBe(false);

			const undo = await restoreCheckpoint({ cwd: repo }, result.safetyCheckpoint!.id);
			expect(undo).toMatchObject({ success: true });
			expect(read('later.txt')).toBe('local edit\n');
		});
	});

	it('does not report files outside a sparse checkout as deleted', async () => {
		write('in/file.txt', 'one\n');
		write('out/file.txt', 'one\n');
		git('add', '.');
		git('commit', '-m', 'dirs');
		const created = await createCheckpoint({ cwd: repo });
		write('out/file.txt', 'two\n');
		git('commit', '-am', 'out');
		git('sparse-checkout', 'set', 'in');
		write('in/file.txt', 'edit\n');
		const before = { status: status(), index: index() };

		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id);
		expect(result).toMatchObject({ success: true });
		expect(read('in/file.txt')).toBe('one\n');
		// The commit after the checkpoint changed it. Nothing was deleted.
		expect(status()).toEqual(['M  out/file.txt']);

		const undo = await restoreCheckpoint({ cwd: repo }, result.safetyCheckpoint!.id);
		expect(undo).toMatchObject({ success: true });
		expect({ status: status(), index: index() }).toEqual(before);
		expect(exists('out/file.txt')).toBe(false);
	});

	describe('with a file present outside a sparse checkout', () => {
		let earlier: string;

		beforeEach(async () => {
			write('in/file.txt', 'one\n');
			write('out/file.txt', 'one\n');
			git('add', '.');
			git('commit', '-m', 'dirs');
			earlier = (await createCheckpoint({ cwd: repo })).checkpoint!.id;
			git('sparse-checkout', 'set', 'in');
		});

		it('refuses when it was edited, and changes nothing', async () => {
			write('out/file.txt', 'local edit\n');
			write('in/file.txt', 'edit\n');
			const before = status();
			const refusal =
				/outside the sparse checkout: out\/file\.txt\. Stage them with "git add --sparse"/;

			expect((await createCheckpoint({ cwd: repo })).error).toMatch(refusal);
			const result = await restoreCheckpoint({ cwd: repo }, earlier);
			expect(result.success).toBe(false);
			expect(result.error).toMatch(refusal);
			expect(status()).toEqual(before);
			expect(read('out/file.txt')).toBe('local edit\n');
			expect(read('in/file.txt')).toBe('edit\n');
		});

		it('keeps the edit through a restore once it is staged as the message says', async () => {
			write('out/file.txt', 'local edit\n');
			git('add', '--sparse', 'out/file.txt');

			const result = await restoreCheckpoint({ cwd: repo }, earlier);
			expect(result).toMatchObject({ success: true });
			expect(git('show', ':out/file.txt')).toBe('one\n');
			// As after any git checkout, a path outside the selection is in the index only.
			expect(exists('out/file.txt')).toBe(false);

			const undo = await restoreCheckpoint({ cwd: repo }, result.safetyCheckpoint!.id);
			expect(undo).toMatchObject({ success: true });
			expect(git('show', ':out/file.txt')).toBe('local edit\n');
			expect(exists('out/file.txt')).toBe(false);
			expect(status()).toEqual(['M  out/file.txt']);
		});

		it('takes the checkpoint when its content is unchanged', async () => {
			write('out/file.txt', 'one\n');
			write('in/file.txt', 'edit\n');
			expect(await createCheckpoint({ cwd: repo })).toMatchObject({ success: true });
		});

		it('takes the checkpoint while a nested repository has uncommitted work', async () => {
			const nested = path.join(repo, 'in/nested');
			git('init', '-q', nested);
			write('in/nested/a.txt', 'a\n');
			git('-C', nested, 'add', '.');
			git('-C', nested, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a');
			write('in/nested/a.txt', 'uncommitted\n');
			expect(await createCheckpoint({ cwd: repo })).toMatchObject({ success: true });
		});
	});
});

describe('restoreCheckpoint while something works in the tree', () => {
	it.each([
		['before it starts', 0],
		['by the time the safety checkpoint is taken', 1],
	])('changes nothing when an agent is working %s', async (_when, clearAnswers) => {
		const created = await createCheckpoint({ cwd: repo });
		write('tracked.txt', 'agent edit\n');
		write('new.txt', 'agent file\n');
		const before = status();
		let asked = 0;

		const result = await restoreCheckpoint({ cwd: repo }, created.checkpoint!.id, async () =>
			asked++ < clearAnswers ? null : 'Docs is working in this working tree.'
		);

		expect(result).toEqual({ success: false, error: 'Docs is working in this working tree.' });
		expect(status()).toEqual(before);
		expect(read('new.txt')).toBe('agent file\n');
		const { checkpoints } = await listCheckpoints({ cwd: repo });
		expect(checkpoints.map((c) => c.id)).toEqual([created.checkpoint!.id]);
	});
});

describe('createCheckpoint when git stalls', () => {
	// A killed filter keeps its directory open on Windows, so the fixture could
	// not be deleted there.
	it.skipIf(process.platform === 'win32')(
		'gives up at the time limit and lets the next checkpoint run',
		async () => {
			git('config', 'filter.stall.clean', 'sleep 20');
			write('.gitattributes', '*.big filter=stall\n');
			write('file.big', 'x\n');
			const before = status();

			const stalled = await createCheckpoint({ cwd: repo, timeLimitMs: 1500 });
			expect(stalled.success).toBe(false);
			expect(stalled.error).toMatch(/did not finish reading the working tree in time/);
			expect(status()).toEqual(before);

			git('config', 'filter.stall.clean', 'cat');
			expect((await createCheckpoint({ cwd: repo })).success).toBe(true);
		}
	);

	describe('over SSH', () => {
		const sshRemote: SshRemoteConfig = {
			id: 'remote',
			name: 'Remote',
			host: 'remote.test',
			port: 22,
			username: 'dev',
			privateKeyPath: '',
			enabled: true,
		};
		const stopped = { stdout: '', stderr: 'Command failed: ssh dev@remote.test', exitCode: 255 };

		/** The repository answers as the remote's, except `stalled`, which ssh ends at its limit. */
		async function whenStalled(stalled: string) {
			const actual = await vi.importActual<typeof import('../../../main/utils/remote-git')>(
				'../../../main/utils/remote-git'
			);
			vi.mocked(execGit).mockImplementation(async (args, _cwd, _ssh, _remoteCwd, options) => {
				if (args[0] !== stalled) return actual.execGit(args, repo, null, undefined, options);
				expect(options?.timeout).toBeGreaterThan(0);
				vi.setSystemTime(Date.now() + options!.timeout!);
				return stopped;
			});
			vi.mocked(execShellRemote).mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
		}

		beforeEach(() => {
			vi.useFakeTimers({ toFake: ['Date'] });
		});

		afterEach(() => {
			vi.useRealTimers();
			vi.mocked(execGit).mockReset();
			vi.mocked(execShellRemote).mockReset();
		});

		it('says the time ran out, and limits the cleanup on the same server', async () => {
			await whenStalled('add');
			const result = await createCheckpoint({ cwd: repo, remoteCwd: repo, sshRemote });
			expect(result.error).toMatch(/did not finish reading the working tree in time/);
			expect(execShellRemote).toHaveBeenCalledOnce();
			expect(vi.mocked(execShellRemote).mock.calls[0][2]?.timeoutMs).toBeGreaterThan(0);
		});

		it.each<[string, (target: CheckpointTarget) => Promise<{ success: boolean; error?: string }>]>([
			['checkpoint', (target) => createCheckpoint(target)],
			['restore', (target) => restoreCheckpoint(target, '20261229-101500-abc123')],
		])('a %s gives up on a server that never says where the tree is', async (_name, start) => {
			await whenStalled('rev-parse');
			expect(await start({ cwd: repo, remoteCwd: repo, sshRemote })).toEqual({
				success: false,
				error: 'Git did not answer in time',
			});
		});
	});
});

describe('deleteCheckpoint', () => {
	it('removes the ref without touching the working tree', async () => {
		write('tracked.txt', 'in progress\n');
		const created = await createCheckpoint({ cwd: repo });

		const result = await deleteCheckpoint({ cwd: repo }, created.checkpoint!.id);
		expect(result.success).toBe(true);

		expect((await listCheckpoints({ cwd: repo })).checkpoints).toEqual([]);
		expect(read('tracked.txt')).toBe('in progress\n');
	});

	it('refuses an unknown id', async () => {
		const result = await deleteCheckpoint({ cwd: repo }, '20260101T000000Z-nope12');
		expect(result.success).toBe(false);
	});
});

describe('getCheckpoint', () => {
	it('finds a checkpoint by id', async () => {
		const created = await createCheckpoint({ cwd: repo }, { label: 'findme' });
		const found = await getCheckpoint({ cwd: repo }, created.checkpoint!.id);
		expect(found?.label).toBe('findme');
	});

	it('returns null for an unknown id', async () => {
		expect(await getCheckpoint({ cwd: repo }, '20260101T000000Z-nope12')).toBeNull();
	});
});
