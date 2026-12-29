/**
 * Which GitHub account Cue's own `gh` calls act as.
 *
 * The prompt-injection screen does not score what that account wrote (see
 * `splitGitHubOutsideTexts()`), so the answer has to come from GitHub, asked
 * with the credentials the poller uses. The name in `gh auth status` is not
 * enough: it is also printed for a login whose token no longer works, and it
 * says nothing about a token from a secret file (`buildGhEnv`).
 */

import { logger } from '../utils/logger';
import { createTtlPromiseCache } from '../utils/ttl-promise-cache';
import { readGhApi } from './cue-gh-api';

/** How long a login is kept. After `gh auth switch`, the new account counts within this time. */
const LOGIN_TTL_MS = 10 * 60_000;
/** How long a failed lookup is kept, so a burst of events asks once. */
const LOGIN_FAILURE_TTL_MS = 60_000;

const logins = createTtlPromiseCache<string | null>(LOGIN_TTL_MS, (login) => login !== null, {
	failureTtlMs: LOGIN_FAILURE_TTL_MS,
});

async function askGhLogin(host: string): Promise<string | null> {
	const result = await readGhApi(host, 'user', '.login');
	if (result.ok) return result.output;
	logger.warn(
		`Could not tell which account gh uses on ${host}, so Cue screens all GitHub text`,
		'[CUE]',
		{ stderr: result.error }
	);
	return null;
}

/**
 * The login `gh` acts as on a GitHub host, or null when it cannot be told.
 * Cached, so a poll that fires many events runs `gh` once.
 */
export function lookupGhLogin(host: string): Promise<string | null> {
	const key = host.toLowerCase();
	return logins.get(key, () => askGhLogin(key));
}

/** Test-only: forget every login. */
export function resetGhLoginCacheForTests(): void {
	logins.clear();
}
