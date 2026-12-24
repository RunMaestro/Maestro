import type { AutoDriveFilter } from '../../shared/autoDriveFilter';

export const PR_INSTRUCTIONS = 'When you open a pull request, ask for a code review.';

/** A filter that passes its checks, for {@link PR_INSTRUCTIONS}. */
export const PR_FILTER: AutoDriveFilter = {
	patterns: [
		{ id: 'pull-request', regex: '\\b(?:pull requests?|prs?|merge requests?)\\b' },
		{ id: 'pull-url', regex: '\\/pull\\/\\d' },
	],
	match: [
		'Opened PR #412 with the fix.',
		'The pull request is up.',
		'It is at https://github.com/a/b/pull/88 now.',
		'Merge request created and assigned.',
	],
	skip: [
		'Done. The button is blue on hover.',
		'All 12 tests pass.',
		'Committed as 4f2a91c.',
		'The page is published.',
	],
};
