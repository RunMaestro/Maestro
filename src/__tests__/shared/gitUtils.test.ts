/**
 * Tests for shared git utilities
 */

import {
	parseGitStatusPorcelain,
	countUncommittedChanges,
	hasUncommittedChanges,
	parseGitNumstat,
	parseGitBehindAhead,
	parseGitBranches,
	parseGitTags,
	remoteUrlToBrowserUrl,
	isImageFile,
	getImageMimeType,
	isWorktreeAlreadyUsedError,
	isNotAGitRepositoryError,
	parseWorktreePathForBranch,
	sanitizeGitBranchName,
	formatGitChangeSummary,
	gitRefArgProblem,
} from '../../shared/gitUtils';
import { formatCount } from '../../shared/formatters';

describe('gitUtils', () => {
	describe('parseGitStatusPorcelain', () => {
		it('parses empty output', () => {
			expect(parseGitStatusPorcelain('')).toEqual([]);
			expect(parseGitStatusPorcelain('   ')).toEqual([]);
			expect(parseGitStatusPorcelain('\n')).toEqual([]);
		});

		it('parses modified files', () => {
			const output = ' M src/index.ts\n M src/utils.ts\n';
			const result = parseGitStatusPorcelain(output);
			expect(result).toEqual([
				{ path: 'src/index.ts', status: ' M' },
				{ path: 'src/utils.ts', status: ' M' },
			]);
		});

		it('parses untracked files', () => {
			const output = '?? new-file.ts\n?? another.ts\n';
			const result = parseGitStatusPorcelain(output);
			expect(result).toEqual([
				{ path: 'new-file.ts', status: '??' },
				{ path: 'another.ts', status: '??' },
			]);
		});

		it('parses staged files', () => {
			const output = 'A  staged.ts\nM  modified-staged.ts\n';
			const result = parseGitStatusPorcelain(output);
			expect(result).toEqual([
				{ path: 'staged.ts', status: 'A ' },
				{ path: 'modified-staged.ts', status: 'M ' },
			]);
		});

		it('parses renamed files', () => {
			const output = 'R  old-name.ts -> new-name.ts\n';
			const result = parseGitStatusPorcelain(output);
			expect(result).toEqual([{ path: 'old-name.ts', status: 'R ', renamedTo: 'new-name.ts' }]);
		});

		it('keeps a name that contains the rename arrow whole', () => {
			expect(
				parseGitStatusPorcelain('R  old.ts -> "new -> name.ts"\n M "literal -> suffix.ts"\n')
			).toEqual([
				{ path: 'old.ts', status: 'R ', renamedTo: '"new -> name.ts"' },
				{ path: '"literal -> suffix.ts"', status: ' M' },
			]);
		});

		it('parses deleted files', () => {
			const output = ' D deleted.ts\nD  staged-delete.ts\n';
			const result = parseGitStatusPorcelain(output);
			expect(result).toEqual([
				{ path: 'deleted.ts', status: ' D' },
				{ path: 'staged-delete.ts', status: 'D ' },
			]);
		});

		it('parses mixed status codes', () => {
			const output = 'MM both-modified.ts\nAM added-then-modified.ts\n';
			const result = parseGitStatusPorcelain(output);
			expect(result).toEqual([
				{ path: 'both-modified.ts', status: 'MM' },
				{ path: 'added-then-modified.ts', status: 'AM' },
			]);
		});

		it('handles null/undefined input gracefully', () => {
			expect(parseGitStatusPorcelain(null as unknown as string)).toEqual([]);
			expect(parseGitStatusPorcelain(undefined as unknown as string)).toEqual([]);
		});
	});

	describe('countUncommittedChanges', () => {
		it('returns 0 for empty output', () => {
			expect(countUncommittedChanges('')).toBe(0);
			expect(countUncommittedChanges('   ')).toBe(0);
			expect(countUncommittedChanges('\n')).toBe(0);
		});

		it('counts changes correctly', () => {
			expect(countUncommittedChanges(' M file1.ts\n M file2.ts\n')).toBe(2);
			expect(countUncommittedChanges(' M file1.ts\n')).toBe(1);
		});
	});

	describe('hasUncommittedChanges', () => {
		it('returns false for empty output', () => {
			expect(hasUncommittedChanges('')).toBe(false);
			expect(hasUncommittedChanges('   ')).toBe(false);
			expect(hasUncommittedChanges('\n  \n')).toBe(false);
		});

		it('returns true for non-empty output', () => {
			expect(hasUncommittedChanges(' M file.ts')).toBe(true);
		});
	});

	describe('parseGitNumstat', () => {
		it('parses empty output', () => {
			expect(parseGitNumstat('')).toEqual([]);
			expect(parseGitNumstat('   ')).toEqual([]);
		});

		it('parses numstat output', () => {
			const output = '10\t5\tsrc/index.ts\n20\t0\tsrc/new.ts\n';
			const result = parseGitNumstat(output);
			expect(result).toEqual([
				{ path: 'src/index.ts', additions: 10, deletions: 5 },
				{ path: 'src/new.ts', additions: 20, deletions: 0 },
			]);
		});

		it('handles binary files (- values)', () => {
			const output = '-\t-\timage.png\n10\t5\ttext.ts\n';
			const result = parseGitNumstat(output);
			expect(result).toEqual([
				{ path: 'image.png', additions: 0, deletions: 0 },
				{ path: 'text.ts', additions: 10, deletions: 5 },
			]);
		});

		it('handles null/undefined input gracefully', () => {
			expect(parseGitNumstat(null as unknown as string)).toEqual([]);
			expect(parseGitNumstat(undefined as unknown as string)).toEqual([]);
		});
	});

	describe('parseGitBehindAhead', () => {
		it('parses empty output', () => {
			expect(parseGitBehindAhead('')).toEqual({ behind: 0, ahead: 0 });
			expect(parseGitBehindAhead('   ')).toEqual({ behind: 0, ahead: 0 });
		});

		it('parses behind/ahead counts', () => {
			expect(parseGitBehindAhead('3\t5')).toEqual({ behind: 3, ahead: 5 });
			expect(parseGitBehindAhead('0\t10')).toEqual({ behind: 0, ahead: 10 });
			expect(parseGitBehindAhead('5\t0')).toEqual({ behind: 5, ahead: 0 });
		});

		it('handles whitespace variations', () => {
			expect(parseGitBehindAhead('  3  5  ')).toEqual({ behind: 3, ahead: 5 });
			expect(parseGitBehindAhead('3\t\t5\n')).toEqual({ behind: 3, ahead: 5 });
		});

		it('handles invalid input gracefully', () => {
			// parseInt on invalid string returns NaN, which || 0 converts to 0
			expect(parseGitBehindAhead('invalid')).toEqual({ behind: 0, ahead: 0 });
			expect(parseGitBehindAhead(null as unknown as string)).toEqual({ behind: 0, ahead: 0 });
		});
	});

	describe('parseGitBranches', () => {
		it('parses empty output', () => {
			expect(parseGitBranches('')).toEqual([]);
			expect(parseGitBranches('   ')).toEqual([]);
		});

		it('parses local branches', () => {
			const output = 'main\nfeature/foo\ndevelop\n';
			expect(parseGitBranches(output)).toEqual(['main', 'feature/foo', 'develop']);
		});

		it('removes origin/ prefix and deduplicates', () => {
			const output = 'main\norigin/main\nfeature/foo\norigin/feature/foo\n';
			expect(parseGitBranches(output)).toEqual(['main', 'feature/foo']);
		});

		it('filters out HEAD', () => {
			const output = 'main\nHEAD\nfeature\n';
			expect(parseGitBranches(output)).toEqual(['main', 'feature']);
		});

		it('handles whitespace', () => {
			const output = '  main  \n  feature  \n';
			expect(parseGitBranches(output)).toEqual(['main', 'feature']);
		});
	});

	describe('parseGitTags', () => {
		it('parses empty output', () => {
			expect(parseGitTags('')).toEqual([]);
			expect(parseGitTags('   ')).toEqual([]);
		});

		it('parses tags', () => {
			const output = 'v1.0.0\nv1.1.0\nv2.0.0\n';
			expect(parseGitTags(output)).toEqual(['v1.0.0', 'v1.1.0', 'v2.0.0']);
		});

		it('handles whitespace', () => {
			const output = '  v1.0.0  \n  v2.0.0  \n';
			expect(parseGitTags(output)).toEqual(['v1.0.0', 'v2.0.0']);
		});
	});

	describe('remoteUrlToBrowserUrl', () => {
		it('handles empty/null input', () => {
			expect(remoteUrlToBrowserUrl('')).toBeNull();
			expect(remoteUrlToBrowserUrl(null as unknown as string)).toBeNull();
		});

		it('converts SSH format', () => {
			expect(remoteUrlToBrowserUrl('git@github.com:user/repo.git')).toBe(
				'https://github.com/user/repo'
			);
			expect(remoteUrlToBrowserUrl('git@gitlab.com:user/repo.git')).toBe(
				'https://gitlab.com/user/repo'
			);
		});

		it('converts HTTPS format', () => {
			expect(remoteUrlToBrowserUrl('https://github.com/user/repo.git')).toBe(
				'https://github.com/user/repo'
			);
			expect(remoteUrlToBrowserUrl('https://github.com/user/repo')).toBe(
				'https://github.com/user/repo'
			);
		});

		it('converts HTTP format', () => {
			expect(remoteUrlToBrowserUrl('http://github.com/user/repo.git')).toBe(
				'http://github.com/user/repo'
			);
		});

		it('converts ssh:// format', () => {
			expect(remoteUrlToBrowserUrl('ssh://git@github.com/user/repo.git')).toBe(
				'https://github.com/user/repo'
			);
			expect(remoteUrlToBrowserUrl('ssh://github.com/user/repo.git')).toBe(
				'https://github.com/user/repo'
			);
		});

		it('handles whitespace', () => {
			expect(remoteUrlToBrowserUrl('  git@github.com:user/repo.git  ')).toBe(
				'https://github.com/user/repo'
			);
		});

		it('returns null for unknown formats', () => {
			expect(remoteUrlToBrowserUrl('unknown://something')).toBeNull();
			expect(remoteUrlToBrowserUrl('just-a-string')).toBeNull();
		});

		it('handles malformed HTTPS+SSH hybrid URLs (MAESTRO-43)', () => {
			// Some git clients may produce malformed URLs that mix HTTPS and SSH formats
			expect(remoteUrlToBrowserUrl('https://git@github.com:chancegraff/project-aig')).toBe(
				'https://github.com/chancegraff/project-aig'
			);
			expect(remoteUrlToBrowserUrl('http://git@github.com:user/repo.git')).toBe(
				'https://github.com/user/repo'
			);
			expect(remoteUrlToBrowserUrl('https://git@gitlab.com:org/project.git')).toBe(
				'https://gitlab.com/org/project'
			);
		});
	});

	describe('isImageFile', () => {
		it('identifies image files', () => {
			expect(isImageFile('image.png')).toBe(true);
			expect(isImageFile('photo.jpg')).toBe(true);
			expect(isImageFile('photo.jpeg')).toBe(true);
			expect(isImageFile('animation.gif')).toBe(true);
			expect(isImageFile('icon.svg')).toBe(true);
			expect(isImageFile('icon.ico')).toBe(true);
			expect(isImageFile('image.webp')).toBe(true);
			expect(isImageFile('image.avif')).toBe(true);
			expect(isImageFile('image.bmp')).toBe(true);
		});

		it('rejects non-image files', () => {
			expect(isImageFile('code.ts')).toBe(false);
			expect(isImageFile('data.json')).toBe(false);
			expect(isImageFile('readme.md')).toBe(false);
			expect(isImageFile('noextension')).toBe(false);
		});

		it('handles paths with directories', () => {
			expect(isImageFile('/path/to/image.png')).toBe(true);
			expect(isImageFile('folder/code.ts')).toBe(false);
		});

		it('is case insensitive', () => {
			expect(isImageFile('image.PNG')).toBe(true);
			expect(isImageFile('image.Jpg')).toBe(true);
		});
	});

	describe('getImageMimeType', () => {
		it('returns correct MIME types', () => {
			expect(getImageMimeType('png')).toBe('image/png');
			expect(getImageMimeType('jpg')).toBe('image/jpeg');
			expect(getImageMimeType('jpeg')).toBe('image/jpeg');
			expect(getImageMimeType('gif')).toBe('image/gif');
			expect(getImageMimeType('svg')).toBe('image/svg+xml');
			expect(getImageMimeType('webp')).toBe('image/webp');
			expect(getImageMimeType('ico')).toBe('image/x-icon');
			expect(getImageMimeType('bmp')).toBe('image/bmp');
		});

		// A JPEG labeled `image/jpg` decodes to an empty NativeImage, which is what
		// broke "Copy Image" on every .jpg in the app.
		it('normalizes case and a leading dot', () => {
			expect(getImageMimeType('.JPG')).toBe('image/jpeg');
			expect(getImageMimeType('.PNG')).toBe('image/png');
			expect(getImageMimeType('SVG')).toBe('image/svg+xml');
		});
	});

	describe('isNotAGitRepositoryError', () => {
		it('detects the message git prints outside a repo', () => {
			expect(
				isNotAGitRepositoryError(
					'fatal: not a git repository (or any of the parent directories): .git'
				)
			).toBe(true);
		});

		it('detects a broken .git file pointing at a missing gitdir', () => {
			expect(
				isNotAGitRepositoryError('fatal: not a git repository: /repo/.git/worktrees/feature')
			).toBe(true);
		});

		it('returns false for connection, path, and empty errors', () => {
			expect(
				isNotAGitRepositoryError('ssh: connect to host example port 22: Connection refused')
			).toBe(false);
			expect(isNotAGitRepositoryError('cd: /missing: No such file or directory')).toBe(false);
			expect(isNotAGitRepositoryError('')).toBe(false);
			expect(isNotAGitRepositoryError(undefined)).toBe(false);
		});
	});

	describe('isWorktreeAlreadyUsedError', () => {
		it('detects modern git "already checked out" message', () => {
			expect(
				isWorktreeAlreadyUsedError(
					"fatal: 'fix/files-panel-polish' is already checked out at '/home/chris/code/wt/fix/files-panel-polish'"
				)
			).toBe(true);
		});

		it('detects legacy "already used by worktree" message', () => {
			expect(
				isWorktreeAlreadyUsedError(
					"fatal: 'main' is already used by worktree at '/home/chris/code/repo'"
				)
			).toBe(true);
		});

		it('is case insensitive', () => {
			expect(isWorktreeAlreadyUsedError("FATAL: 'b' IS ALREADY CHECKED OUT AT '/x'")).toBe(true);
		});

		it('returns false for unrelated errors', () => {
			expect(isWorktreeAlreadyUsedError('fatal: not a git repository')).toBe(false);
			expect(isWorktreeAlreadyUsedError("fatal: '/x' already exists")).toBe(false);
			expect(isWorktreeAlreadyUsedError('')).toBe(false);
		});
	});

	describe('parseWorktreePathForBranch', () => {
		const sample = [
			'worktree /home/chris/code/repo',
			'HEAD abc123',
			'branch refs/heads/main',
			'',
			'worktree /home/chris/code/wt/fix/files-panel-polish',
			'HEAD def456',
			'branch refs/heads/fix/files-panel-polish',
			'',
			'worktree /home/chris/code/wt/detached',
			'HEAD 789abc',
			'detached',
		].join('\n');

		it('returns the worktree path for a matching branch', () => {
			expect(parseWorktreePathForBranch(sample, 'fix/files-panel-polish')).toBe(
				'/home/chris/code/wt/fix/files-panel-polish'
			);
		});

		it('returns the worktree path for the main repo branch', () => {
			expect(parseWorktreePathForBranch(sample, 'main')).toBe('/home/chris/code/repo');
		});

		it('skips the main worktree when linkedOnly is set (#2189)', () => {
			expect(parseWorktreePathForBranch(sample, 'main', { linkedOnly: true })).toBeNull();
			expect(
				parseWorktreePathForBranch(sample, 'fix/files-panel-polish', { linkedOnly: true })
			).toBe('/home/chris/code/wt/fix/files-panel-polish');
		});

		it('returns null when the branch is not found', () => {
			expect(parseWorktreePathForBranch(sample, 'nope')).toBeNull();
		});

		it('skips detached worktrees', () => {
			expect(parseWorktreePathForBranch(sample, 'detached')).toBeNull();
		});

		it('handles CRLF line endings', () => {
			const crlf = sample.replace(/\n/g, '\r\n');
			expect(parseWorktreePathForBranch(crlf, 'main')).toBe('/home/chris/code/repo');
		});

		it('returns null for empty input', () => {
			expect(parseWorktreePathForBranch('', 'main')).toBeNull();
			expect(parseWorktreePathForBranch(sample, '')).toBeNull();
		});
	});

	describe('sanitizeGitBranchName', () => {
		it('replaces internal whitespace with a single hyphen', () => {
			expect(sanitizeGitBranchName('Cue Dashboard')).toBe('Cue-Dashboard');
			expect(sanitizeGitBranchName('feature   xyz')).toBe('feature-xyz');
			expect(sanitizeGitBranchName('  leading and trailing  ')).toBe('leading-and-trailing');
		});

		it('substitutes characters that git refuses', () => {
			expect(sanitizeGitBranchName('feat~bad')).toBe('feat-bad');
			expect(sanitizeGitBranchName('with:colon')).toBe('with-colon');
			expect(sanitizeGitBranchName('star*name')).toBe('star-name');
			expect(sanitizeGitBranchName('back\\slash')).toBe('back-slash');
		});

		it('preserves valid characters and slashes', () => {
			expect(sanitizeGitBranchName('feature/auth-flow_v2.1')).toBe('feature/auth-flow_v2.1');
		});

		it('flattens forbidden sequences', () => {
			expect(sanitizeGitBranchName('a..b')).toBe('a.b');
			expect(sanitizeGitBranchName('a@{b')).toBe('a-b');
			expect(sanitizeGitBranchName('a//b')).toBe('a/b');
		});

		it('strips leading and trailing junk', () => {
			expect(sanitizeGitBranchName('-leading')).toBe('leading');
			expect(sanitizeGitBranchName('/leading')).toBe('leading');
			expect(sanitizeGitBranchName('trailing/')).toBe('trailing');
			expect(sanitizeGitBranchName('trailing.')).toBe('trailing');
			expect(sanitizeGitBranchName('feat.lock')).toBe('feat');
		});

		it('keeps a trailing hyphen because git branch names allow it', () => {
			expect(sanitizeGitBranchName('cue-dashboard-')).toBe('cue-dashboard-');
		});

		it('can preserve incomplete suffixes while editing a branch name', () => {
			expect(sanitizeGitBranchName('cue-', { allowIncomplete: true })).toBe('cue-');
			expect(sanitizeGitBranchName('feature/', { allowIncomplete: true })).toBe('feature/');
			expect(sanitizeGitBranchName('release/v1.', { allowIncomplete: true })).toBe('release/v1.');
			expect(sanitizeGitBranchName('feat.lock', { allowIncomplete: true })).toBe('feat.lock');
		});

		it('returns an empty string for input that has nothing usable', () => {
			expect(sanitizeGitBranchName('')).toBe('');
			expect(sanitizeGitBranchName('   ')).toBe('');
			expect(sanitizeGitBranchName('///')).toBe('');
		});
	});

	describe('formatGitChangeSummary', () => {
		it('reads out the line counts and the file total', () => {
			expect(
				formatGitChangeSummary({ fileCount: 5, additions: 206, deletions: 37, modified: 5 })
			).toBe('+206 −37 ~5 in 5 files');
		});

		it('keeps large counts exact, with digit grouping', () => {
			expect(
				formatGitChangeSummary({
					fileCount: 1187,
					additions: 661787,
					deletions: 520035,
					modified: 187,
				})
			).toBe(`+${formatCount(661787)} −${formatCount(520035)} ~187 in ${formatCount(1187)} files`);
		});

		it('omits the parts that are zero', () => {
			expect(
				formatGitChangeSummary({ fileCount: 1, additions: 12, deletions: 0, modified: 0 })
			).toBe('+12 in 1 file');
		});

		// Only the active agent is polled with numstat, so the rest have counts only.
		it('falls back to the file count when no lines were counted', () => {
			expect(
				formatGitChangeSummary({ fileCount: 4, additions: 0, deletions: 0, modified: 0 })
			).toBe('4 files changed');
		});

		it('reports a clean tree', () => {
			expect(
				formatGitChangeSummary({ fileCount: 0, additions: 0, deletions: 0, modified: 0 })
			).toBe('No uncommitted changes');
		});
	});

	describe('gitRefArgProblem', () => {
		it.each([
			'main',
			'feature/new-feature',
			'v1.0.0',
			'abc1234',
			'HEAD',
			'HEAD~1',
			'^main',
			'@{-1}',
			':/fix',
			'origin/main...HEAD',
			// A dash later in the name is ordinary.
			'fix-the-bug',
		])('accepts %s', (ref) => {
			expect(gitRefArgProblem(ref)).toBeNull();
		});

		it.each(['--output=/tmp/x', '-f', '-c', '-', '--orphan=x', '-1'])(
			'refuses %s, which git would read as an option',
			(ref) => {
				expect(gitRefArgProblem(ref)).toBe(
					`Invalid ref: ${ref} (it starts with "-", so git would read it as an option)`
				);
			}
		);

		it('refuses a value that is not a non-empty string', () => {
			for (const value of ['', undefined, null, 42, ['main'], { ref: 'main' }]) {
				expect(gitRefArgProblem(value)).toBe('Invalid ref: expected a non-empty string');
			}
		});

		it('names the argument with the label the caller gives', () => {
			expect(gitRefArgProblem('--output=/tmp/x', 'revision')).toBe(
				'Invalid revision: --output=/tmp/x (it starts with "-", so git would read it as an option)'
			);
			expect(gitRefArgProblem('', 'branch name')).toBe(
				'Invalid branch name: expected a non-empty string'
			);
		});
	});
});
