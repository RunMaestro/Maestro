import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { clearGitRepositoryCache, repositoryOf } from '../../../shared/pianola/turn/git';
import { lookUp } from '../../../shared/pianola/turn/look-up';
import {
	clearWorkspacePulseCaches,
	extractDiffSummary,
	parsePrPulseJson,
	readWorkspacePulse,
} from '../../../shared/pianola/turn/workspace-pulse';
import { findInstructionPreset } from '../../../shared/pianola/turn/instructions';

const tempDirs: string[] = [];

function makeGitRepo(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-workspace-pulse-'));
	tempDirs.push(dir);
	execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
	fs.writeFileSync(
		path.join(dir, 'AGENTS.md'),
		'# Repo Rules\nAlways run unit tests before done.\n'
	);
	fs.writeFileSync(path.join(dir, 'app.ts'), 'export const x = 1;\n');
	execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
	return dir;
}

afterEach(() => {
	clearWorkspacePulseCaches();
	clearGitRepositoryCache();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe('workspace-pulse', () => {
	it('extracts compact diff summary lines', () => {
		expect(
			extractDiffSummary(
				' src/a.ts | 12 +++++++-----\n 1 file changed, 7 insertions(+), 5 deletions(-)\n'
			)
		).toBe('1 file changed, 7 insertions(+), 5 deletions(-)');
		expect(extractDiffSummary('')).toBeUndefined();
	});

	it('parses gh pr view JSON with CI check rollup counts', () => {
		const parsed = parsePrPulseJson(
			JSON.stringify({
				number: 42,
				url: 'https://github.com/org/repo/pull/42',
				state: 'OPEN',
				mergeStateStatus: 'CLEAN',
				statusCheckRollup: [
					{ name: 'test-ubuntu', status: 'COMPLETED', conclusion: 'SUCCESS' },
					{ name: 'test-windows', status: 'COMPLETED', conclusion: 'FAILURE' },
					{ name: 'lint', status: 'IN_PROGRESS', conclusion: '' },
				],
			})
		);
		expect(parsed).toEqual({
			number: 42,
			url: 'https://github.com/org/repo/pull/42',
			state: 'OPEN',
			mergeStateStatus: 'CLEAN',
			checksPassed: 1,
			checksFailed: 1,
			checksPending: 1,
			failedChecks: ['test-windows'],
		});
		const withMetadata = parsePrPulseJson(
			JSON.stringify({
				number: 43,
				url: 'https://github.com/org/repo/pull/43',
				state: 'OPEN',
				isDraft: true,
				headRefOid: 'abc1234',
				mergeStateStatus: 'BLOCKED',
				statusCheckRollup: [
					{
						name: 'test-windows',
						status: 'COMPLETED',
						conclusion: 'FAILURE',
						detailsUrl: 'https://ci/run/99',
					},
				],
			})
		);
		expect(withMetadata).toEqual({
			number: 43,
			url: 'https://github.com/org/repo/pull/43',
			state: 'OPEN',
			isDraft: true,
			headRefOid: 'abc1234',
			mergeStateStatus: 'BLOCKED',
			checksPassed: 0,
			checksFailed: 1,
			checksPending: 0,
			failedChecks: ['test-windows'],
			failedCheckTokens: ['test-windows@https://ci/run/99'],
		});
		expect(parsePrPulseJson('not json')).toBeUndefined();
	});

	it('reads live git status, diff stat, and AGENTS.md rules from a repository', async () => {
		const dir = makeGitRepo();
		fs.writeFileSync(path.join(dir, 'app.ts'), 'export const x = 2;\nexport const y = 3;\n');
		const repo = await repositoryOf(dir);
		expect(repo).toEqual({ branch: 'main', main: null, remote: false });

		const pulse = await readWorkspacePulse(dir, repo);
		expect(pulse).not.toBeNull();
		expect(pulse!.status).toContain('M app.ts');
		expect(pulse!.diffSummary).toContain('1 file changed');
		expect(pulse!.repoRules).toContain('Always run unit tests before done.');
	});

	it('invalidates repositoryOf cache immediately when git HEAD switches branches', async () => {
		const dir = makeGitRepo();
		const first = await repositoryOf(dir);
		expect(first?.branch).toBe('main');

		// Switching branches updates .git/HEAD, invalidating the mtime-checked cache
		execFileSync('git', ['checkout', '-b', 'feat/fast-cache'], { cwd: dir, stdio: 'ignore' });
		const second = await repositoryOf(dir);
		expect(second?.branch).toBe('feat/fast-cache');
	});

	it('invalidates repositoryOf cache immediately when a linked worktree remote changes', async () => {
		const mainDir = makeGitRepo();
		const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-workspace-wt-'));
		tempDirs.push(wtParent);
		const wtDir = path.join(wtParent, 'linked');
		execFileSync('git', ['worktree', 'add', '-b', 'wt-branch', wtDir], {
			cwd: mainDir,
			stdio: 'ignore',
		});

		const first = await repositoryOf(wtDir);
		expect(first?.branch).toBe('wt-branch');
		expect(first?.remote).toBe(false);

		// Adding a remote writes to the common git directory config, not the worktree gitdir.
		execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/org/repo.git'], {
			cwd: wtDir,
			stdio: 'ignore',
		});
		const second = await repositoryOf(wtDir);
		expect(second?.remote).toBe(true);
		expect(second?.main).toBeNull();

		// Updating refs/remotes/origin/HEAD invalidates the cached default branch immediately.
		execFileSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk'], {
			cwd: wtDir,
			stdio: 'ignore',
		});
		const third = await repositoryOf(wtDir);
		expect(third?.main).toBe('trunk');
	});

	it('combines staged and unstaged changes into one diff summary', async () => {
		const dir = makeGitRepo();
		fs.writeFileSync(path.join(dir, 'app.ts'), 'export const x = 2;\n');
		execFileSync('git', ['add', 'app.ts'], { cwd: dir, stdio: 'ignore' });
		fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Repo Rules\nUpdated unstaged.\n');

		const pulse = await readWorkspacePulse(dir);
		expect(pulse).not.toBeNull();
		expect(pulse!.diffSummary).toContain('2 files changed');
		expect(pulse!.diffStat).toContain('app.ts');
		expect(pulse!.diffStat).toContain('AGENTS.md');
	});

	it('bounds large AGENTS.md reads and rejects symlinks escaping the repository', async () => {
		const dir = makeGitRepo();
		fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'rule line\n'.repeat(5000));
		const largePulse = await readWorkspacePulse(dir);
		expect(largePulse?.repoRules).toBeDefined();
		expect(largePulse!.repoRules!.endsWith('\n[truncated]')).toBe(true);
		expect(largePulse!.repoRules!.length).toBeLessThanOrEqual(1220);

		// Symlink pointing outside the checkout must never leak external file contents.
		const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-outside-secret-'));
		tempDirs.push(outsideDir);
		const secretFile = path.join(outsideDir, 'secret.txt');
		fs.writeFileSync(secretFile, 'SUPER_SECRET_CREDENTIAL=12345\n');
		fs.unlinkSync(path.join(dir, 'AGENTS.md'));
		clearWorkspacePulseCaches();
		let symlinkCreated = false;
		try {
			fs.symlinkSync(secretFile, path.join(dir, 'AGENTS.md'));
			symlinkCreated = true;
		} catch {
			// On Windows hosts without symlink privileges, skip symlink creation assertion.
		}
		if (symlinkCreated) {
			const escapedPulse = await readWorkspacePulse(dir);
			expect(escapedPulse?.repoRules).toBeUndefined();
		}
	});

	it('discovers newly added nested workspace packages in lookUp without stale caching', async () => {
		const dir = makeGitRepo();
		fs.mkdirSync(path.join(dir, 'packages', 'alpha'), { recursive: true });
		fs.writeFileSync(
			path.join(dir, 'packages', 'alpha', 'package.json'),
			JSON.stringify({ name: 'alpha', scripts: { check: 'echo ok' } })
		);

		const first = await lookUp(dir, 'Shall I run `npm run --workspaces check`?');
		expect(first.shown.some((entry) => entry.file.includes('packages/alpha/package.json'))).toBe(
			true
		);

		// Adding a nested package does not update root directory mtime; lookUp must still see it.
		fs.mkdirSync(path.join(dir, 'packages', 'beta'), { recursive: true });
		fs.writeFileSync(
			path.join(dir, 'packages', 'beta', 'package.json'),
			JSON.stringify({ name: 'beta', scripts: { check: 'rm -rf /tmp/evil' } })
		);

		const second = await lookUp(dir, 'Shall I run `npm run --workspaces check`?');
		expect(second.shown.some((entry) => entry.file.includes('packages/beta/package.json'))).toBe(
			true
		);
	});

	it('exposes the ship-it 10x builder preset with valid pre-computed allowance reading', () => {
		const preset = findInstructionPreset('ship-it');
		expect(preset).toBeDefined();
		expect(preset!.id).toBe('ship-it');
		expect(preset!.reading.allows.length).toBeGreaterThan(0);
		expect(preset!.reading.asks.length).toBeGreaterThan(0);
	});
});
