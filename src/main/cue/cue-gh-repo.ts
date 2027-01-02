/**
 * Whether the text of a GitHub item is public already.
 *
 * Cue's second opinion can send a flagged text to a cloud engine
 * (`src/main/local-models/cue-second-opinion.ts`), and may do that only with text
 * anyone can read. So the answer comes from GitHub at the moment it is needed,
 * never from the event or a cache: a repository can go private. Everything that
 * is not a clear yes is a no.
 */

import { gitHubComRepo } from '../../shared/cue/outside-text';
import { logger } from '../utils/logger';
import { readGhApi } from './cue-gh-api';

/** Public by both of GitHub's fields: `private` alone is false for an `internal` repository. */
const PUBLIC_QUERY = '.private == false and .visibility == "public"';

/** Whether a `github.*` event's item is in a repository GitHub says is public. */
export async function isInPublicGitHubRepo(payload: Record<string, unknown>): Promise<boolean> {
	const repo = gitHubComRepo(payload);
	if (!repo) return false;
	const result = await readGhApi('github.com', `repos/${repo}`, PUBLIC_QUERY);
	if (result.ok) return result.output === 'true';
	logger.warn('Could not tell whether a GitHub repository is public', '[CUE]', {
		stderr: result.error,
	});
	return false;
}
