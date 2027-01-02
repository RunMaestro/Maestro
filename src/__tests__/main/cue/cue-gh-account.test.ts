/**
 * Which GitHub login Cue's own `gh` calls act as. A wrong answer here exempts
 * somebody else's text from the prompt-injection screen, so every failure has
 * to read as "not known", and a poll must not run `gh` once per event.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const execFileNoThrow = vi.hoisted(() => vi.fn());
vi.mock('../../../main/utils/execFile', () => ({ execFileNoThrow }));
vi.mock('../../../main/utils/cliDetection', () => ({
	getExpandedEnv: () => ({ PATH: '/bin' }),
	resolveGhPath: async () => '/bin/gh',
}));

import { lookupGhLogin, resetGhLoginCacheForTests } from '../../../main/cue/cue-gh-account';

const answer = (stdout: string, exitCode: number | string = 0) => ({
	stdout,
	stderr: '',
	exitCode,
});

describe('lookupGhLogin', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		execFileNoThrow.mockReset();
		resetGhLoginCacheForTests();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('asks GitHub once per host for a burst of events, and again later', async () => {
		execFileNoThrow.mockResolvedValue(answer('octocat\n'));

		const logins = await Promise.all([lookupGhLogin('github.com'), lookupGhLogin('GitHub.com')]);
		expect(logins).toEqual(['octocat', 'octocat']);
		expect(execFileNoThrow).toHaveBeenCalledTimes(1);
		expect(execFileNoThrow.mock.calls[0][1]).toEqual([
			'api',
			'user',
			'--hostname',
			'github.com',
			'--jq',
			'.login',
		]);

		await lookupGhLogin('ghe.example.com');
		expect(execFileNoThrow).toHaveBeenCalledTimes(2);

		vi.advanceTimersByTime(11 * 60_000);
		await lookupGhLogin('github.com');
		expect(execFileNoThrow).toHaveBeenCalledTimes(3);
	});

	it('reads a failure or an empty answer as not known, and asks again after a minute', async () => {
		for (const failed of [answer('octocat', 1), answer('', 0), answer('', 'ENOENT')]) {
			resetGhLoginCacheForTests();
			execFileNoThrow.mockReset().mockResolvedValue(failed);
			expect(await lookupGhLogin('github.com')).toBeNull();
			expect(await lookupGhLogin('github.com')).toBeNull();
			expect(execFileNoThrow).toHaveBeenCalledTimes(1);

			vi.advanceTimersByTime(61_000);
			execFileNoThrow.mockResolvedValue(answer('octocat'));
			expect(await lookupGhLogin('github.com')).toBe('octocat');
		}
	});
});
