/**
 * Whether an item's text is public already. A wrong yes sends private text to a
 * cloud engine, so everything that is not a clear yes from GitHub is a no.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const execFileNoThrow = vi.hoisted(() => vi.fn());
vi.mock('../../../main/utils/execFile', () => ({ execFileNoThrow }));
vi.mock('../../../main/utils/cliDetection', () => ({
	getExpandedEnv: () => ({ PATH: '/bin' }),
	resolveGhPath: async () => '/bin/gh',
}));

import { isInPublicGitHubRepo } from '../../../main/cue/cue-gh-repo';

const answer = (stdout: string, exitCode = 0) => ({ stdout, stderr: '', exitCode });
const issue = { url: 'https://github.com/acme/widgets/issues/7', repo: 'other/public' };

describe('isInPublicGitHubRepo', () => {
	beforeEach(() => {
		execFileNoThrow.mockReset();
	});

	it("asks GitHub every time, about the repository in the item's link", async () => {
		execFileNoThrow.mockResolvedValue(answer('true\n'));
		expect(await isInPublicGitHubRepo(issue)).toBe(true);
		const args = execFileNoThrow.mock.calls[0][1] as string[];
		expect(args).toContain('repos/acme/widgets');
		expect(args.at(-1)).toContain('.private == false and .visibility == "public"');

		execFileNoThrow.mockResolvedValue(answer('false\n'));
		expect(await isInPublicGitHubRepo(issue)).toBe(false);
	});

	it('is a no when GitHub does not answer', async () => {
		for (const failed of [answer('true', 1), answer(''), answer('null')]) {
			execFileNoThrow.mockResolvedValue(failed);
			expect(await isInPublicGitHubRepo(issue)).toBe(false);
		}
	});

	it('is a no for another host or no link, without asking', async () => {
		for (const url of ['https://ghe.example.com/acme/widgets/issues/7', undefined]) {
			expect(await isInPublicGitHubRepo({ ...issue, url })).toBe(false);
		}
		expect(execFileNoThrow).not.toHaveBeenCalled();
	});
});
