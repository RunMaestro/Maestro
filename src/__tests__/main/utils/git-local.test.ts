import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import os from 'os';
import * as path from 'path';
import {
	invalidateLocalGitCache,
	isLocalGitWorkTree,
	localGitPathsOverlap,
	normalizeLocalGitCachePath,
	readLocalGitBranch,
	resolveLocalGitDir,
	statLocalGitConfig,
	statLocalGitLogSignature,
	statLocalGitRefsSignature,
	statLocalGitRefsSignatureWithRoot,
} from '../../../main/utils/git-local';
import { withPlatform } from '../../helpers/pathExpect';

function createGitDir(gitDir: string, headContent = 'ref: refs/heads/main\n'): void {
	fs.mkdirSync(path.join(gitDir, 'objects'), { recursive: true });
	fs.mkdirSync(path.join(gitDir, 'refs', 'heads'), { recursive: true });
	fs.mkdirSync(path.join(gitDir, 'refs', 'tags'), { recursive: true });
	fs.writeFileSync(path.join(gitDir, 'HEAD'), headContent, 'utf-8');
	fs.writeFileSync(
		path.join(gitDir, 'config'),
		'[core]\n\trepositoryformatversion = 0\n\tbare = false\n',
		'utf-8'
	);
}

describe('git-local', () => {
	let tempRoot: string;
	let prevGlobalConfig: string | undefined;

	beforeEach(() => {
		invalidateLocalGitCache();
		tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-git-local-')));
		// The global git config is read from the home folder. A developer's own
		// ~/.gitconfig with an [include] or [includeIf] turns config caching off by
		// design, so an empty home keeps these tests from depending on that file.
		const home = path.join(tempRoot, 'home');
		fs.mkdirSync(home);
		vi.spyOn(os, 'homedir').mockReturnValue(home);
		// A GIT_CONFIG_GLOBAL set by the shell or CI replaces the home file, and an
		// ambient XDG_CONFIG_HOME adds its own. Pinning GIT_CONFIG_GLOBAL inside the
		// empty home covers both, since git reads no XDG file while it is set.
		prevGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
		process.env.GIT_CONFIG_GLOBAL = path.join(home, '.gitconfig');
	});

	afterEach(() => {
		invalidateLocalGitCache();
		if (prevGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
		else process.env.GIT_CONFIG_GLOBAL = prevGlobalConfig;
		vi.restoreAllMocks();
		vi.useRealTimers();
		fs.rmSync(tempRoot, { recursive: true, force: true });
	});

	describe('normalizeLocalGitCachePath & localGitPathsOverlap', () => {
		it('preserves path case on darwin and linux so case-sensitive volumes do not share cache keys', () => {
			for (const platform of ['darwin', 'linux'] as const) {
				withPlatform(platform, () => {
					const upper = normalizeLocalGitCachePath('/work/Repo');
					const lower = normalizeLocalGitCachePath('/work/repo');
					const nestedUpper = normalizeLocalGitCachePath('/work/Repo/packages/app');

					expect(upper).not.toBe(lower);
					expect(localGitPathsOverlap(upper, lower)).toBe(false);
					expect(localGitPathsOverlap(upper, nestedUpper)).toBe(true);
					expect(localGitPathsOverlap(lower, nestedUpper)).toBe(false);
				});
			}
		});

		it('folds path case on win32 so differently cased paths share cache keys', () => {
			withPlatform('win32', () => {
				const upper = normalizeLocalGitCachePath('/work/Repo');
				const lower = normalizeLocalGitCachePath('/work/repo');
				const nestedUpper = normalizeLocalGitCachePath('/work/Repo/packages/app');

				expect(upper).toBe(lower);
				expect(localGitPathsOverlap(upper, lower)).toBe(true);
				expect(localGitPathsOverlap(lower, nestedUpper)).toBe(true);
			});
		});
	});

	describe('resolveLocalGitDir & isLocalGitWorkTree', () => {
		it('detects a normal repository root and nested subdirectories', async () => {
			const repoDir = path.join(tempRoot, 'repo');
			const nestedDir = path.join(repoDir, 'src', 'components', 'deep');
			fs.mkdirSync(nestedDir, { recursive: true });
			createGitDir(path.join(repoDir, '.git'));

			const rootInfo = await resolveLocalGitDir(repoDir);
			expect(rootInfo).toEqual({
				isWorkTree: true,
				gitDir: path.join(repoDir, '.git'),
				commonDir: path.join(repoDir, '.git'),
				workTreeRoot: repoDir,
			});
			expect(await isLocalGitWorkTree(repoDir)).toBe(true);

			const nestedInfo = await resolveLocalGitDir(nestedDir);
			expect(nestedInfo).toEqual({
				isWorkTree: true,
				gitDir: path.join(repoDir, '.git'),
				commonDir: path.join(repoDir, '.git'),
				workTreeRoot: repoDir,
			});
			expect(await isLocalGitWorkTree(nestedDir)).toBe(true);
		});

		it('detects a linked worktree with .git file and commondir', async () => {
			const mainRepo = path.join(tempRoot, 'main-repo');
			const mainGitDir = path.join(mainRepo, '.git');
			const worktreeGitDir = path.join(mainGitDir, 'worktrees', 'feat-1');
			const linkedWorktree = path.join(tempRoot, 'wt-feat-1');
			const linkedSubdir = path.join(linkedWorktree, 'packages', 'app');

			createGitDir(mainGitDir, 'ref: refs/heads/main\n');
			fs.mkdirSync(worktreeGitDir, { recursive: true });
			fs.writeFileSync(path.join(worktreeGitDir, 'HEAD'), 'ref: refs/heads/feat-1\n', 'utf-8');
			fs.writeFileSync(path.join(worktreeGitDir, 'commondir'), '../..\n', 'utf-8');

			fs.mkdirSync(linkedSubdir, { recursive: true });
			fs.writeFileSync(path.join(linkedWorktree, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf-8');

			const info = await resolveLocalGitDir(linkedSubdir);
			expect(info).toEqual({
				isWorkTree: true,
				gitDir: worktreeGitDir,
				commonDir: mainGitDir,
				workTreeRoot: linkedWorktree,
			});
			expect(await isLocalGitWorkTree(linkedWorktree)).toBe(true);
			expect(await isLocalGitWorkTree(linkedSubdir)).toBe(true);
		});

		it('detects a submodule with relative gitdir and no commondir', async () => {
			const parentRepo = path.join(tempRoot, 'parent');
			const submoduleGitDir = path.join(parentRepo, '.git', 'modules', 'sub');
			const submoduleWorkTree = path.join(parentRepo, 'libs', 'sub');

			createGitDir(path.join(parentRepo, '.git'));
			createGitDir(submoduleGitDir, 'ref: refs/heads/sub-main\n');
			fs.mkdirSync(submoduleWorkTree, { recursive: true });
			fs.writeFileSync(
				path.join(submoduleWorkTree, '.git'),
				'gitdir: ../../.git/modules/sub\n',
				'utf-8'
			);

			const info = await resolveLocalGitDir(submoduleWorkTree);
			expect(info).toEqual({
				isWorkTree: true,
				gitDir: submoduleGitDir,
				commonDir: submoduleGitDir,
				workTreeRoot: submoduleWorkTree,
			});
			expect(await isLocalGitWorkTree(submoduleWorkTree)).toBe(true);
		});

		it('returns isWorkTree=false when cwd is inside a .git directory', async () => {
			const repoDir = path.join(tempRoot, 'repo-dotgit');
			const dotGit = path.join(repoDir, '.git');
			createGitDir(dotGit);

			expect((await resolveLocalGitDir(dotGit)).isWorkTree).toBe(false);
			expect(await isLocalGitWorkTree(dotGit)).toBe(false);

			const objectsDir = path.join(dotGit, 'objects');
			expect((await resolveLocalGitDir(objectsDir)).isWorkTree).toBe(false);
			expect(await isLocalGitWorkTree(objectsDir)).toBe(false);

			const refsHeadsDir = path.join(dotGit, 'refs', 'heads');
			expect((await resolveLocalGitDir(refsHeadsDir)).isWorkTree).toBe(false);
			expect(await isLocalGitWorkTree(refsHeadsDir)).toBe(false);
		});

		it('returns isWorkTree=false for a bare repository and its subdirectories', async () => {
			const bareRepo = path.join(tempRoot, 'bare.git');
			createGitDir(bareRepo);

			expect((await resolveLocalGitDir(bareRepo)).isWorkTree).toBe(false);
			expect(await isLocalGitWorkTree(bareRepo)).toBe(false);

			expect((await resolveLocalGitDir(path.join(bareRepo, 'objects'))).isWorkTree).toBe(false);
			expect(await isLocalGitWorkTree(path.join(bareRepo, 'refs', 'heads'))).toBe(false);
		});

		it('returns isWorkTree=false for a bare repo nested inside a normal worktree', async () => {
			const outerRepo = path.join(tempRoot, 'outer');
			createGitDir(path.join(outerRepo, '.git'));
			const nestedBare = path.join(outerRepo, 'fixtures', 'nested.git');
			createGitDir(nestedBare);

			expect(await isLocalGitWorkTree(outerRepo)).toBe(true);
			expect(await isLocalGitWorkTree(nestedBare)).toBe(false);
			expect(await isLocalGitWorkTree(path.join(nestedBare, 'objects'))).toBe(false);
		});

		it('returns isWorkTree=false for non-repos, nonexistent dirs, and malformed .git files', async () => {
			const plainDir = path.join(tempRoot, 'not-a-repo');
			fs.mkdirSync(plainDir, { recursive: true });
			expect(await isLocalGitWorkTree(plainDir)).toBe(false);

			// Nonexistent subdirectory inside a real repo must still return false
			const realRepo = path.join(tempRoot, 'real-repo');
			createGitDir(path.join(realRepo, '.git'));
			expect(await isLocalGitWorkTree(path.join(realRepo, 'does-not-exist'))).toBe(false);

			// Corrupt .git file without gitdir:
			const badGitFileRepo = path.join(tempRoot, 'bad-gitfile');
			fs.mkdirSync(badGitFileRepo, { recursive: true });
			fs.writeFileSync(path.join(badGitFileRepo, '.git'), 'not a valid gitfile\n', 'utf-8');
			expect(await isLocalGitWorkTree(badGitFileRepo)).toBe(false);

			// .git file pointing to nonexistent gitdir target
			const danglingGitFile = path.join(tempRoot, 'dangling-gitfile');
			fs.mkdirSync(danglingGitFile, { recursive: true });
			fs.writeFileSync(
				path.join(danglingGitFile, '.git'),
				'gitdir: ./missing-target-dir\n',
				'utf-8'
			);
			expect(await isLocalGitWorkTree(danglingGitFile)).toBe(false);

			// Root drive termination does not hang or throw
			const rootDir = path.parse(tempRoot).root;
			await expect(resolveLocalGitDir(rootDir)).resolves.toBeDefined();
		});

		it('resolves symlinked working directories via their physical repository ancestors', async () => {
			const repoDir = path.join(tempRoot, 'physical-repo');
			const nestedDir = path.join(repoDir, 'packages', 'app');
			const dotGitDir = path.join(repoDir, '.git');
			fs.mkdirSync(nestedDir, { recursive: true });
			createGitDir(dotGitDir, 'ref: refs/heads/feat/symlink\n');

			const linkType = process.platform === 'win32' ? 'junction' : 'dir';
			const aliasDir = path.join(tempRoot, 'symlink-to-app');
			fs.symlinkSync(nestedDir, aliasDir, linkType);

			// Resolving through the symlink walks the physical parents and finds `.git`.
			const info = await resolveLocalGitDir(aliasDir);
			expect(info).toEqual({
				isWorkTree: true,
				gitDir: dotGitDir,
				commonDir: dotGitDir,
				workTreeRoot: repoDir,
			});
			expect(await isLocalGitWorkTree(aliasDir)).toBe(true);
			expect(await readLocalGitBranch(aliasDir)).toBe('feat/symlink');

			const cfg = await statLocalGitConfig(aliasDir);
			expect(cfg).not.toBeNull();
			expect(cfg!.configPath).toBe(path.join(dotGitDir, 'config'));

			// Signatures match between the symlink alias and the physical repo path.
			expect(await statLocalGitRefsSignature(aliasDir)).toBe(
				await statLocalGitRefsSignature(repoDir)
			);
			expect(await statLocalGitLogSignature(aliasDir)).toEqual(
				await statLocalGitLogSignature(repoDir)
			);

			// Invalidating the physical repo path clears the cached symlink worktree entry.
			fs.rmSync(dotGitDir, { recursive: true, force: true });
			expect(await isLocalGitWorkTree(aliasDir)).toBe(true);
			invalidateLocalGitCache(repoDir);
			expect(await isLocalGitWorkTree(aliasDir)).toBe(false);

			// Recreate `.git` and verify a symlink pointing directly into `.git` is NOT a worktree.
			createGitDir(dotGitDir, 'ref: refs/heads/main\n');
			const dotGitAlias = path.join(tempRoot, 'symlink-to-dotgit');
			fs.symlinkSync(dotGitDir, dotGitAlias, linkType);
			expect((await resolveLocalGitDir(dotGitAlias)).isWorkTree).toBe(false);
			expect(await isLocalGitWorkTree(dotGitAlias)).toBe(false);
		});

		it('caches positive results for 5s, never caches false, and respects invalidation', async () => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-12-14T12:00:00Z'));

			const dir = path.join(tempRoot, 'init-later');
			fs.mkdirSync(dir, { recursive: true });

			// Negative result is NOT cached: creating .git immediately flips result to true.
			expect(await isLocalGitWorkTree(dir)).toBe(false);
			createGitDir(path.join(dir, '.git'));
			expect(await isLocalGitWorkTree(dir)).toBe(true);

			// Positive result IS cached for 5s: removing .git stays cached until TTL or invalidation.
			fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
			expect(await isLocalGitWorkTree(dir)).toBe(true);

			// Explicit invalidation clears cached positive entry immediately.
			invalidateLocalGitCache(dir);
			expect(await isLocalGitWorkTree(dir)).toBe(false);

			// Re-create .git, warm cache, and verify TTL expiry after 5s.
			createGitDir(path.join(dir, '.git'));
			expect(await isLocalGitWorkTree(dir)).toBe(true);
			fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
			vi.advanceTimersByTime(5_001);
			expect(await isLocalGitWorkTree(dir)).toBe(false);
		});
	});

	describe('readLocalGitBranch', () => {
		it('reads standard, slash-named, detached SHA-1/SHA-256, and linked worktree HEADs', async () => {
			const repoDir = path.join(tempRoot, 'branch-repo');
			const gitDir = path.join(repoDir, '.git');
			createGitDir(gitDir, 'ref: refs/heads/main\n');
			expect(await readLocalGitBranch(repoDir)).toBe('main');

			fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feature/perf-r4\r\n', 'utf-8');
			expect(await readLocalGitBranch(repoDir)).toBe('feature/perf-r4');

			// Detached SHA-1 (40 hex)
			fs.writeFileSync(
				path.join(gitDir, 'HEAD'),
				'0123456789abcdef0123456789abcdef01234567\n',
				'utf-8'
			);
			expect(await readLocalGitBranch(repoDir)).toBe('HEAD');

			// Detached SHA-256 (64 hex)
			fs.writeFileSync(
				path.join(gitDir, 'HEAD'),
				'0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n',
				'utf-8'
			);
			expect(await readLocalGitBranch(repoDir)).toBe('HEAD');

			// Linked worktree reads its own HEAD, not the main repo's HEAD
			const wtGitDir = path.join(gitDir, 'worktrees', 'wt-a');
			const wtDir = path.join(tempRoot, 'wt-a');
			fs.mkdirSync(wtGitDir, { recursive: true });
			fs.mkdirSync(wtDir, { recursive: true });
			fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/wt-branch\n', 'utf-8');
			fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf-8');
			fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf-8');
			expect(await readLocalGitBranch(wtDir)).toBe('wt-branch');
		});

		it('returns null for unexpected HEAD formats, reftable sentinel, or non-repos', async () => {
			const repoDir = path.join(tempRoot, 'weird-head');
			const gitDir = path.join(repoDir, '.git');
			createGitDir(gitDir, 'ref: refs/heads/.invalid\n');
			expect(await readLocalGitBranch(repoDir)).toBeNull();

			fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/tags/v1.0.0\n', 'utf-8');
			expect(await readLocalGitBranch(repoDir)).toBeNull();

			fs.writeFileSync(path.join(gitDir, 'HEAD'), 'corrupt-content\n', 'utf-8');
			expect(await readLocalGitBranch(repoDir)).toBeNull();

			const nonRepo = path.join(tempRoot, 'non-repo-branch');
			fs.mkdirSync(nonRepo, { recursive: true });
			expect(await readLocalGitBranch(nonRepo)).toBeNull();
		});
	});

	describe('statLocalGitRefsSignature & statLocalGitConfig', () => {
		it('produces a signature that changes when refs/heads, refs/tags, packed-refs, or HEAD mutate', async () => {
			const repoDir = path.join(tempRoot, 'refs-repo');
			const gitDir = path.join(repoDir, '.git');
			createGitDir(gitDir, 'ref: refs/heads/main\n');

			const sig1 = await statLocalGitRefsSignature(repoDir);
			expect(sig1).toBeTruthy();
			expect(await statLocalGitRefsSignature(repoDir)).toBe(sig1);

			// Mutate HEAD content/size -> signature changes
			fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feature/new-branch\n', 'utf-8');
			const sig2 = await statLocalGitRefsSignature(repoDir);
			expect(sig2).not.toBe(sig1);

			// Add packed-refs -> signature changes
			fs.writeFileSync(
				path.join(gitDir, 'packed-refs'),
				'# pack-refs with: peeled\n0123456789abcdef0123456789abcdef01234567 refs/tags/v1.0.0\n',
				'utf-8'
			);
			const sig3 = await statLocalGitRefsSignature(repoDir);
			expect(sig3).not.toBe(sig2);

			// Non-repo returns null
			const nonRepo = path.join(tempRoot, 'plain');
			fs.mkdirSync(nonRepo, { recursive: true });
			expect(await statLocalGitRefsSignature(nonRepo)).toBeNull();
		});

		it('resolves shared commondir config and refs signature for linked worktrees', async () => {
			const mainRepo = path.join(tempRoot, 'wt-main');
			const mainGitDir = path.join(mainRepo, '.git');
			const wtGitDir = path.join(mainGitDir, 'worktrees', 'linked');
			const wtDir = path.join(tempRoot, 'wt-linked');

			createGitDir(mainGitDir);
			fs.mkdirSync(wtGitDir, { recursive: true });
			fs.mkdirSync(wtDir, { recursive: true });
			fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/linked\n', 'utf-8');
			fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf-8');
			fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf-8');

			const cfg = await statLocalGitConfig(wtDir);
			expect(cfg).not.toBeNull();
			expect(cfg!.configPath).toBe(path.join(mainGitDir, 'config'));

			const sigBefore = await statLocalGitRefsSignature(wtDir);
			expect(sigBefore).toBeTruthy();

			// Updating shared packed-refs in mainGitDir changes linked worktree's signature
			fs.writeFileSync(path.join(mainGitDir, 'packed-refs'), '# packed\n', 'utf-8');
			const sigAfter = await statLocalGitRefsSignature(wtDir);
			expect(sigAfter).not.toBe(sigBefore);
		});

		it('statLocalGitLogSignature invalidates on loose ref commit SHA updates, HEAD switches, and bypasses reftable', async () => {
			const repoDir = path.join(tempRoot, 'log-sig-repo');
			const gitDir = path.join(repoDir, '.git');
			const mainRefPath = path.join(gitDir, 'refs', 'heads', 'main');
			createGitDir(gitDir, 'ref: refs/heads/main\n');
			fs.writeFileSync(mainRefPath, '1111111111111111111111111111111111111111\n', 'utf-8');

			const sig1 = await statLocalGitLogSignature(repoDir);
			expect(sig1).not.toBeNull();
			expect(sig1!.workTreeRoot).toBe(repoDir);

			// Same-size overwrite of refs/heads/main (simulates commit/amend/reset in same tick)
			fs.writeFileSync(mainRefPath, '2222222222222222222222222222222222222222\n', 'utf-8');
			const sig2 = await statLocalGitLogSignature(repoDir);
			expect(sig2).not.toBeNull();
			expect(sig2!.signature).not.toBe(sig1!.signature);

			// Detached HEAD commit hash change
			fs.writeFileSync(
				path.join(gitDir, 'HEAD'),
				'3333333333333333333333333333333333333333\n',
				'utf-8'
			);
			const sig3 = await statLocalGitLogSignature(repoDir);
			expect(sig3).not.toBeNull();
			expect(sig3!.signature).not.toBe(sig2!.signature);

			// Reftable sentinel bypasses cross-call log caching
			fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/.invalid\n', 'utf-8');
			expect(await statLocalGitLogSignature(repoDir)).toBeNull();
		});

		it('returns null from statLocalGitRefsSignature and statLocalGitRefsSignatureWithRoot for reftable repos', async () => {
			// Case 1: reftable HEAD sentinel (`ref: refs/heads/.invalid`)
			const sentinelRepo = path.join(tempRoot, 'reftable-sentinel');
			const sentinelGitDir = path.join(sentinelRepo, '.git');
			createGitDir(sentinelGitDir, 'ref: refs/heads/.invalid\n');

			expect(await statLocalGitRefsSignature(sentinelRepo)).toBeNull();
			expect(await statLocalGitRefsSignatureWithRoot(sentinelRepo)).toBeNull();
			expect(await statLocalGitLogSignature(sentinelRepo)).toBeNull();

			// Case 2: reftable backend detected via `<commonDir>/reftable/tables.list`
			const tablesRepo = path.join(tempRoot, 'reftable-tables');
			const tablesGitDir = path.join(tablesRepo, '.git');
			createGitDir(tablesGitDir, 'ref: refs/heads/main\n');
			expect(await statLocalGitRefsSignature(tablesRepo)).toBeTruthy();

			fs.mkdirSync(path.join(tablesGitDir, 'reftable'), { recursive: true });
			fs.writeFileSync(path.join(tablesGitDir, 'reftable', 'tables.list'), '0x01.ref\n', 'utf-8');

			expect(await statLocalGitRefsSignature(tablesRepo)).toBeNull();
			expect(await statLocalGitRefsSignatureWithRoot(tablesRepo)).toBeNull();
			expect(await statLocalGitLogSignature(tablesRepo)).toBeNull();

			// Case 3: linked worktree pointing to a commonDir with reftable storage
			const wtGitDir = path.join(tablesGitDir, 'worktrees', 'wt-reftable');
			const wtDir = path.join(tempRoot, 'wt-reftable');
			fs.mkdirSync(wtGitDir, { recursive: true });
			fs.mkdirSync(wtDir, { recursive: true });
			fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/wt-branch\n', 'utf-8');
			fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf-8');
			fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf-8');

			expect(await statLocalGitRefsSignature(wtDir)).toBeNull();
			expect(await statLocalGitRefsSignatureWithRoot(wtDir)).toBeNull();
			expect(await statLocalGitLogSignature(wtDir)).toBeNull();
		});

		it('statLocalGitConfig tracks global config changes and bypasses cache on [include] / [includeIf]', async () => {
			const repoDir = path.join(tempRoot, 'config-include-repo');
			const gitDir = path.join(repoDir, '.git');
			createGitDir(gitDir);
			const globalCfg = path.join(tempRoot, 'global.gitconfig');
			fs.writeFileSync(globalCfg, '[user]\n\tname = Test\n', 'utf-8');

			const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
			const prevCount = process.env.GIT_CONFIG_COUNT;
			const prevParams = process.env.GIT_CONFIG_PARAMETERS;
			const prevSystem = process.env.GIT_CONFIG_SYSTEM;
			process.env.GIT_CONFIG_GLOBAL = globalCfg;
			delete process.env.GIT_CONFIG_COUNT;
			delete process.env.GIT_CONFIG_PARAMETERS;
			delete process.env.GIT_CONFIG_SYSTEM;

			try {
				const stat1 = await statLocalGitConfig(repoDir);
				expect(stat1).not.toBeNull();

				// Mutating global config (e.g. url.*.insteadOf) invalidates composite signature
				fs.writeFileSync(
					globalCfg,
					'[user]\n\tname = Test\n[url "ssh://git@github.com/"]\n\tinsteadOf = https://github.com/\n',
					'utf-8'
				);
				const stat2 = await statLocalGitConfig(repoDir);
				expect(stat2).not.toBeNull();
				expect(stat2!.signature).not.toBe(stat1!.signature);

				// Global [include] bypasses caching
				fs.writeFileSync(globalCfg, '[include]\n\tpath = ~/.gitconfig.extra\n', 'utf-8');
				expect(await statLocalGitConfig(repoDir)).toBeNull();

				// Clean global config, then repo [includeIf] bypasses caching
				fs.writeFileSync(globalCfg, '[user]\n\tname = Test\n', 'utf-8');
				expect(await statLocalGitConfig(repoDir)).not.toBeNull();
				fs.writeFileSync(
					path.join(gitDir, 'config'),
					'[core]\n\trepositoryformatversion = 0\n[includeIf "gitdir:/work/"]\n\tpath = extra.cfg\n',
					'utf-8'
				);
				expect(await statLocalGitConfig(repoDir)).toBeNull();
			} finally {
				if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
				else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
				if (prevCount === undefined) delete process.env.GIT_CONFIG_COUNT;
				else process.env.GIT_CONFIG_COUNT = prevCount;
				if (prevParams === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
				else process.env.GIT_CONFIG_PARAMETERS = prevParams;
				if (prevSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
				else process.env.GIT_CONFIG_SYSTEM = prevSystem;
			}
		});

		it('statLocalGitConfig resolves relative GIT_CONFIG_GLOBAL/XDG_CONFIG_HOME against cwd and tracks system config', async () => {
			const repoDir = path.join(tempRoot, 'config-rel-sys-repo');
			const gitDir = path.join(repoDir, '.git');
			createGitDir(gitDir);
			const relGlobalFile = path.join(repoDir, 'rel.gitconfig');
			fs.writeFileSync(relGlobalFile, '[user]\n\tname = Rel1\n', 'utf-8');
			const sysCfgFile = path.join(tempRoot, 'system.gitconfig');
			fs.writeFileSync(sysCfgFile, '[core]\n\tautocrlf = false\n', 'utf-8');

			const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
			const prevXdg = process.env.XDG_CONFIG_HOME;
			const prevSystem = process.env.GIT_CONFIG_SYSTEM;
			const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
			const prevCount = process.env.GIT_CONFIG_COUNT;
			const prevParams = process.env.GIT_CONFIG_PARAMETERS;
			delete process.env.GIT_CONFIG_COUNT;
			delete process.env.GIT_CONFIG_PARAMETERS;
			delete process.env.GIT_CONFIG_NOSYSTEM;

			try {
				// Relative GIT_CONFIG_GLOBAL + explicit GIT_CONFIG_SYSTEM both tracked
				process.env.GIT_CONFIG_GLOBAL = 'rel.gitconfig';
				process.env.GIT_CONFIG_SYSTEM = sysCfgFile;
				const s1 = await statLocalGitConfig(repoDir);
				expect(s1).not.toBeNull();

				// Mutating the repo-relative global config invalidates signature
				fs.writeFileSync(
					relGlobalFile,
					'[user]\n\tname = Rel2\n[url "ssh://git@example.com/"]\n\tinsteadOf = https://example.com/\n',
					'utf-8'
				);
				const s2 = await statLocalGitConfig(repoDir);
				expect(s2).not.toBeNull();
				expect(s2!.signature).not.toBe(s1!.signature);

				// Mutating system config invalidates signature
				fs.writeFileSync(
					sysCfgFile,
					'[core]\n\tautocrlf = input\n[url "ssh://sys/"]\n\tinsteadOf = https://sys/\n',
					'utf-8'
				);
				const s3 = await statLocalGitConfig(repoDir);
				expect(s3).not.toBeNull();
				expect(s3!.signature).not.toBe(s2!.signature);

				// System config [include] bypasses caching unless GIT_CONFIG_NOSYSTEM=1
				fs.writeFileSync(sysCfgFile, '[include]\n\tpath = /etc/extra.gitconfig\n', 'utf-8');
				expect(await statLocalGitConfig(repoDir)).toBeNull();
				process.env.GIT_CONFIG_NOSYSTEM = '1';
				expect(await statLocalGitConfig(repoDir)).not.toBeNull();

				// Relative XDG_CONFIG_HOME resolved against repoDir
				delete process.env.GIT_CONFIG_GLOBAL;
				const xdgGitDir = path.join(repoDir, 'rel-xdg', 'git');
				fs.mkdirSync(xdgGitDir, { recursive: true });
				const xdgCfg = path.join(xdgGitDir, 'config');
				fs.writeFileSync(xdgCfg, '[user]\n\tname = Xdg1\n', 'utf-8');
				process.env.XDG_CONFIG_HOME = 'rel-xdg';
				const x1 = await statLocalGitConfig(repoDir);
				expect(x1).not.toBeNull();
				fs.writeFileSync(xdgCfg, '[user]\n\tname = Xdg2-changed\n', 'utf-8');
				const x2 = await statLocalGitConfig(repoDir);
				expect(x2).not.toBeNull();
				expect(x2!.signature).not.toBe(x1!.signature);
			} finally {
				if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
				else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
				if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
				else process.env.XDG_CONFIG_HOME = prevXdg;
				if (prevSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
				else process.env.GIT_CONFIG_SYSTEM = prevSystem;
				if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
				else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
				if (prevCount === undefined) delete process.env.GIT_CONFIG_COUNT;
				else process.env.GIT_CONFIG_COUNT = prevCount;
				if (prevParams === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
				else process.env.GIT_CONFIG_PARAMETERS = prevParams;
			}
		});

		it('does not treat an ordinary .GIT working directory as Git metadata on darwin', async () => {
			// A directory named `.GIT` inside a repo on a case-sensitive macOS volume
			// must still resolve as a worktree, even if it contains files named HEAD/commondir.
			const repoDir = path.join(tempRoot, 'mac-upper-dotgit-repo');
			const gitDir = path.join(repoDir, '.git');
			const subdir = path.join(repoDir, 'sub', '.GIT');
			createGitDir(gitDir);
			fs.mkdirSync(subdir, { recursive: true });

			await withPlatform('darwin', async () => {
				expect(await isLocalGitWorkTree(subdir)).toBe(true);
				// A real `.git` metadata directory is still rejected on darwin.
				expect(await isLocalGitWorkTree(gitDir)).toBe(false);
			});

			// On case-sensitive filesystems (e.g. Linux CI / case-sensitive APFS),
			// verify a worktree named `.GIT` containing ordinary `HEAD` + `commondir`
			// files plus its own `.git` directory is still recognized as a worktree.
			const caseProbe = path.join(tempRoot, 'case-probe');
			fs.mkdirSync(caseProbe, { recursive: true });
			const isCaseSensitive = !fs.existsSync(path.join(tempRoot, 'CASE-PROBE'));
			if (isCaseSensitive) {
				const upperRepo = path.join(tempRoot, 'work', '.GIT');
				createGitDir(path.join(upperRepo, '.git'));
				fs.writeFileSync(path.join(upperRepo, 'HEAD'), 'ordinary file\n', 'utf-8');
				fs.writeFileSync(path.join(upperRepo, 'commondir'), 'ordinary file\n', 'utf-8');
				await withPlatform('darwin', async () => {
					expect(await isLocalGitWorkTree(upperRepo)).toBe(true);
				});
			}
		});
	});
});
