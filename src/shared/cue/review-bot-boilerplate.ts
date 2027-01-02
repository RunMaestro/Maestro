/**
 * The fixed text GitHub review bots (Greptile, CodeRabbit) put around what they
 * write. `unwrapLayoutMarkup()` leaves it out of the copy a prompt-injection
 * classifier reads, because the classifiers score it as an attack on its own.
 *
 * What is listed here reaches the agent UNSCREENED, and anyone can type it, so
 * an entry must be harmless whoever wrote it:
 *   - One exact literal, matched as it is: never a pattern, never "everything
 *     between these two markers". An instruction beside or between two entries
 *     is still scored.
 *   - Nothing that differs from one comment to the next. Where a line has a
 *     variable part (a commit message, a repository, a link), list the fixed
 *     text on each side of it and leave the variable part out.
 *   - Not a list of trusted authors: nothing checks who wrote the comment.
 *
 * When a bot changes its template, change the line here. An entry that no longer
 * matches does no harm: the text is scored again.
 */

const GREPTILE_ASSETS = 'https://greptile-static-assets.s3.amazonaws.com/badges';
const CODERABBIT_ASSETS = 'https://storage.googleapis.com/coderabbit_public_assets';

const greptileButton = (alt: string, file: string): string =>
	`<picture><source media="(prefers-color-scheme: dark)" srcset="${GREPTILE_ASSETS}/${file}Dark.svg?v=2">` +
	`<source media="(prefers-color-scheme: light)" srcset="${GREPTILE_ASSETS}/${file}.svg?v=2">` +
	`<img alt="${alt}" src="${GREPTILE_ASSETS}/${file}.svg?v=2" align="right"></picture>`;

const greptilePriority = (level: number): string =>
	`<img alt="P${level}" src="${GREPTILE_ASSETS}/p${level}.svg?v=9" align="top">`;

const codeRabbitIcon = (name: string): string =>
	`<picture><source media="(prefers-color-scheme: dark)" srcset="${CODERABBIT_ASSETS}/review-comment-icons-v1/${name}-dark.svg">` +
	`<img src="${CODERABBIT_ASSETS}/review-comment-icons-v1/${name}.svg" width="16" height="16" align="absmiddle" alt=""></picture>`;

const codeRabbitRiskIcon = (risk: string): string =>
	`<picture><img src="${CODERABBIT_ASSETS}/review-comment-icons-v1/risk-${risk}-16.svg" width="16" height="16" align="absmiddle" alt=""></picture>`;

const codeRabbitRiskBadge = (name: string, index: number): string =>
	`<picture><source media="(prefers-color-scheme: dark)" srcset="${CODERABBIT_ASSETS}/review-finding-badges-v1/risk-v1/${index + 1}-dark.svg">` +
	`<img src="${CODERABBIT_ASSETS}/review-finding-badges-v1/risk-v1/${index + 1}.svg" width="300" alt="${name} merge risk · Level ${index + 1} of 5"></picture>`;

const GREPTILE: readonly string[] = [
	'<!-- greptile_summary -->',
	...[0, 1, 2, 3, 4, 5].map((score) => `<!-- greptile_confidence_score:${score} -->`),
	'<h2>Findings</h2>',
	'<h3>Summary</h3>',
	'<h3>Diagram</h3>',
	greptileButton('Retrigger', 'Retrigger'),
	greptileButton('View in Greptile', 'ViewInGreptile'),
	...[0, 1, 2, 3].map(greptilePriority),
	"%%{init: {'theme': 'neutral', 'htmlLabels': false}}%%",
	// The footer, around the review count, the commit message and its link, and the repository.
	'<sub>Reviews (',
	') · Last reviewed commit: [',
	'[Reviewed by Greptile v5](https://www.greptile.com/?utm_source=greptile_review&utm_medium=github&utm_campaign=review_public&utm_content=',
];

const CODERABBIT: readonly string[] = [
	'<!-- coderabbit-ai-generated:v1 -->',
	'<!-- This is an auto-generated comment: summarize by coderabbit.ai -->',
	...['review in progress', 'review paused', 'skip review'].flatMap((state) => [
		`<!-- This is an auto-generated comment: ${state} by coderabbit.ai -->`,
		`<!-- end of auto-generated comment: ${state} by coderabbit.ai -->`,
	]),
	'<!-- This is an auto-generated reply by CodeRabbit -->',
	...[
		'architecture_review',
		'change_assessment',
		'final_review_risk',
		'recent_review_status',
		'review_stack_entry',
		'tips',
		'walkthrough',
	].flatMap((section) => [`<!-- ${section}_start -->`, `<!-- ${section}_end -->`]),
	'<!-- architecture_review_partial_coverage -->',
	'<!-- pre_merge_checks_walkthrough_start -->',
	'<!-- autopilot:start -->',
	'<!-- autopilot:end -->',
	`<picture><source media="(prefers-color-scheme: dark)" srcset="${CODERABBIT_ASSETS}/review-stack-buttons-v1/explain-change-dark.svg">` +
		`<source media="(prefers-color-scheme: light)" srcset="${CODERABBIT_ASSETS}/review-stack-buttons-v1/explain-change.svg">` +
		`<img src="${CODERABBIT_ASSETS}/review-stack-buttons-v1/explain-change.svg" alt="Explain Change →" height="32"></picture>`,
	`<picture><source media="(prefers-color-scheme: dark)" srcset="${CODERABBIT_ASSETS}/review-in-progress-v2/loading-dark.gif">` +
		`<source media="(prefers-color-scheme: light)" srcset="${CODERABBIT_ASSETS}/review-in-progress-v2/loading-light.gif">` +
		`<img width="491" alt="CodeRabbit ASCII loading animation" src="${CODERABBIT_ASSETS}/review-in-progress-v2/loading-light.gif"></picture>`,
	`<picture><img src="${CODERABBIT_ASSETS}/review-comment-icons-v1/info.svg" width="16" height="16" align="absmiddle" alt=""></picture>`,
	...['cog', 'git-commit-horizontal', 'file-plus-corner'].map(codeRabbitIcon),
	...['high', 'low', 'normal', 'unassessed'].map(codeRabbitRiskIcon),
	...['Minimal', 'Low', 'Moderate', 'High'].map(codeRabbitRiskBadge),
	'Currently processing new changes in this PR. This may take a few minutes, please wait...',
	'Already reviewed the last commit. Use `@coderabbitai full review` to rerun a review of the entire changeset.',
	'[X](https://twitter.com/intent/tweet?text=I%20just%20used%20%40coderabbitai%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20the%20proprietary%20code.%20Check%20it%20out%3A&url=https%3A//coderabbit.ai)',
	'[Mastodon](https://mastodon.social/share?text=I%20just%20used%20%40coderabbitai%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20the%20proprietary%20code.%20Check%20it%20out%3A%20https%3A%2F%2Fcoderabbit.ai)',
	'[Reddit](https://www.reddit.com/submit?title=Great%20tool%20for%20code%20review%20-%20CodeRabbit&text=I%20just%20used%20CodeRabbit%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20proprietary%20code.%20Check%20it%20out%3A%20https%3A//coderabbit.ai)',
	'[LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fcoderabbit.ai&mini=true&title=Great%20tool%20for%20code%20review%20-%20CodeRabbit&summary=I%20just%20used%20CodeRabbit%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20proprietary%20code)',
];

/** Every literal, longest first, so one that starts with another wins. */
export const REVIEW_BOT_BOILERPLATE: readonly string[] = [...GREPTILE, ...CODERABBIT].sort(
	(a, b) => b.length - a.length
);
