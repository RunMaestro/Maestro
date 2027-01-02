/**
 * One `gh api` read for Cue, outside a poll: with the credentials the poller
 * uses (`buildGhEnv`), on a named host, and with a deadline.
 */

import { getExpandedEnv, resolveGhPath } from '../utils/cliDetection';
import { execFileNoThrow } from '../utils/execFile';
import { buildGhEnv, redactGhTokens } from './cue-gh-token';

const TIMEOUT_MS = 10_000;

/** What `jq` made of the reply, trimmed, or why there is none. An empty reply is none. */
export type CueGhApiResult = { ok: true; output: string } | { ok: false; error: string };

export async function readGhApi(host: string, path: string, jq: string): Promise<CueGhApiResult> {
	const { env, tokens } = buildGhEnv(getExpandedEnv());
	const result = await execFileNoThrow(
		await resolveGhPath(),
		['api', path, '--hostname', host, '--jq', jq],
		undefined,
		{ env, timeout: TIMEOUT_MS }
	);
	const output = result.stdout.trim();
	if (result.exitCode === 0 && output) return { ok: true, output };
	return { ok: false, error: redactGhTokens(result.stderr, tokens) };
}
