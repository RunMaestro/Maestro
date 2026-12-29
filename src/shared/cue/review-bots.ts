/**
 * The code review bots whose comments the prompt-injection screen treats apart
 * (`injection-screen.ts`): they quote code and talk about prompts and agents all
 * day, so a local classifier hit alone does not stop a run on them.
 *
 * A bot is known by its account id AND GitHub's account type, never by its
 * login. `gh pr view --json comments` prints a GitHub App without the `[bot]`
 * suffix, and `greptile-apps` is also the login of an ordinary user account, so
 * anyone could be behind the bare name. The id and the type come from GitHub's
 * REST API (the poller) or from a delivery whose signature was checked. A
 * comment without them is ordinary outside text.
 *
 * The ids are github.com's. On another GitHub host they belong to somebody else,
 * so a caller checks the host first. Pure.
 */

export interface CueReviewBot {
	/** The name a notice shows. */
	name: string;
	/** The app's login, without the `[bot]` suffix. */
	login: string;
	/** The id of the app's bot account on github.com. */
	accountId: number;
}

export const CUE_REVIEW_BOTS: readonly CueReviewBot[] = Object.freeze([
	{ name: 'Greptile', login: 'greptile-apps', accountId: 165735046 },
	{ name: 'CodeRabbit', login: 'coderabbitai', accountId: 136622811 },
]);

/** What GitHub calls the account of an app, as opposed to `User`. */
const BOT_ACCOUNT_TYPE = 'Bot';

/**
 * Whether a login could be a review bot's. A claim, not proof: use it only to
 * decide whether to ask GitHub who the author is.
 */
export function hasReviewBotLogin(login: string): boolean {
	const name = login.toLowerCase().replace(/\[bot\]$/, '');
	return CUE_REVIEW_BOTS.some((bot) => bot.login === name);
}

/** The review bot a github.com comment is by, or null when GitHub did not say so. */
export function verifiedReviewBot(comment: {
	authorId?: unknown;
	authorType?: unknown;
}): CueReviewBot | null {
	if (comment.authorType !== BOT_ACCOUNT_TYPE) return null;
	return CUE_REVIEW_BOTS.find((bot) => bot.accountId === comment.authorId) ?? null;
}
