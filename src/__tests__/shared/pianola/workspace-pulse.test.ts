import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { clearGitRepositoryCache, repositoryOf } from '../../../shared/pianola/turn/git';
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

	it('exposes the ship-it 10x builder preset with valid pre-computed allowance reading', () => {
		const preset = findInstructionPreset('ship-it');
		expect(preset).toBeDefined();
		expect(preset!.id).toBe('ship-it');
		expect(preset!.reading.allows.length).toBeGreaterThan(0);
		expect(preset!.reading.asks.length).toBeGreaterThan(0);
	});
});
