import type { AutoDriveFilter } from '../../shared/autoDriveFilter';

export const PR_INSTRUCTIONS = 'When you open a pull request, ask for a code review.';

/** A filter that passes its checks, for {@link PR_INSTRUCTIONS}. */
export const PR_FILTER: AutoDriveFilter = {
	patterns: [
		{
			id: 'pull-request',
			when: 'always',
			regex: '\\b(?:pull requests?|prs?|merge requests?)\\b',
		},
		{ id: 'pull-url', when: 'always', regex: '\\/pull\\/\\d' },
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

export const COST_INSTRUCTIONS = 'If it costs less than $5, go ahead.';

/** A filter that narrows questions to one subject, for {@link COST_INSTRUCTIONS}. */
export const COST_FILTER: AutoDriveFilter = {
	patterns: [
		{ id: 'states-a-price', when: 'asked', regex: '\\$ ?\\d' },
		{ id: 'price-words', when: 'asked', regex: '\\b(?:costs?|dollars?|cents)\\b' },
	],
	match: [
		'The full run is about $3. Shall I start it?',
		'It costs two dollars. Want me to run it?',
		'Ready when you are. Expect $1.20 in tokens.',
		'This needs your approval: 40 cents per image.',
	],
	skip: [
		'Which color do you want?',
		'Shall I rename the file?',
		'Done. The run came to $2.10.',
		'All 12 tests pass.',
	],
};
