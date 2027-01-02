/**
 * The text of a Cue event that came from outside: what a GitHub item or a
 * webhook delivery carries that somebody other than the user wrote.
 *
 * Every check on such an event reads it through this module, so the local
 * prompt-injection screen (`injection-screen.ts`), the opt-in SusFactor check
 * (`src/main/cue/cue-susfactor.ts`) and the Safety tab all mean the same text
 * by "the item". Pure: no model call, no storage.
 *
 * {@link collectGitHubOutsideTexts} splits a GitHub event into the pieces the
 * local screen scores one by one. The split was measured on public GitHub texts and
 * labeled attacks (docs/agent-guides/CUE-PIPELINE.md, "Injection screen measurements"):
 *   - Title, branch, labels and body are ONE text. A title or a branch name on
 *     its own is so short that a classifier flags ordinary ones.
 *   - New comments are their own text: other people wrote them, later.
 *   - Text a reader cannot see, an HTML comment in the item body, is ALSO
 *     scored by itself. Inside a long body an instruction hidden there is
 *     diluted below every usable threshold; alone it is not. New comments and
 *     reviews are left out of this: 44% of what review bots hide there scores as
 *     an attack, and `gh` does not say which comments a bot wrote, so there is
 *     nobody safe to exempt.
 *   - The classifiers read the item and the comments with ordinary HTML layout
 *     markup unwrapped (`layout-markup.ts`), as {@link CueOutsideText.scoredText}.
 *     Everything else (the quarantine hash, the card, the agent) reads the raw
 *     `text`.
 *   - What the signed-in GitHub account wrote is not outside text, so
 *     {@link splitGitHubOutsideTexts} leaves it out, piece by piece: the item by
 *     the item's author, each comment by its own.
 *   - The new comments of a verified review bot (`review-bots.ts`) are a text of
 *     their own, marked {@link CueOutsideText.reviewBot}, so the rule for a bot
 *     never covers a person's comment beside it.
 */

import { formatCountNoun } from '../formatters';
import { CUE_GITHUB_EVENTS } from '../templateVariables';
import type { CueEvent } from './contracts';
import { unwrapLayoutMarkup } from './layout-markup';
import { verifiedReviewBot } from './review-bots';

/** Event types whose payload holds text from outside. */
const CUE_GITHUB_EVENT_TYPES: ReadonlySet<string> = new Set(CUE_GITHUB_EVENTS);

/** Whether an event type is one of GitHub's. */
export function isCueGitHubEventType(eventType: string | undefined): boolean {
	return eventType !== undefined && CUE_GITHUB_EVENT_TYPES.has(eventType);
}

/**
 * Whether an event of this type comes from outside: somebody who is not the
 * user can cause it and writes what it carries.
 */
export function isCueOutsideEventType(eventType: string | undefined): boolean {
	return eventType === 'webhook.received' || isCueGitHubEventType(eventType);
}

type Payload = Record<string, unknown>;

export function asRecord(value: unknown): Payload | null {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Payload) : null;
}

export function nonBlankString(value: unknown): string | null {
	return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** Join the parts that hold text, with a blank line between them. */
function joinTexts(parts: readonly unknown[]): string {
	return parts
		.map(nonBlankString)
		.filter((part): part is string => part !== null)
		.join('\n\n');
}

/** Label names as one string, from a list, a list of objects, or a string. */
export function extractLabelsText(value: unknown): string {
	if (typeof value === 'string') return value;
	if (!Array.isArray(value)) return '';
	return value
		.map((entry) => nonBlankString(entry) ?? nonBlankString(asRecord(entry)?.name))
		.filter((name): name is string => name !== null)
		.join(', ');
}

/** The item's labels, and the one a `github.label` event is about. */
function gitHubLabelParts(payload: Payload): unknown[] {
	const labels = extractLabelsText(payload.labels);
	return [labels, payload.label === labels ? null : payload.label];
}

/** The review body of a `pull_request_review`. */
function gitHubReviewParts(payload: Payload): unknown[] {
	return [payload.review_body, asRecord(payload.review)?.body];
}

/**
 * The item itself: title, fork-controllable `head_branch`, `labels` / `label`,
 * body, and the review body of a `pull_request_review`. Repository identity,
 * author login, and URLs are left out.
 */
function gitHubItemParts(payload: Payload): unknown[] {
	return [
		payload.title,
		payload.head_branch,
		...gitHubLabelParts(payload),
		payload.body,
		...gitHubReviewParts(payload),
	];
}

/** The comments that are new since the last event. */
function gitHubComments(payload: Payload): Array<Payload | null> {
	return Array.isArray(payload.new_comments) ? payload.new_comments.map(asRecord) : [];
}

/** The bodies of the comments that are new since the last event. */
function gitHubCommentParts(payload: Payload): unknown[] {
	return gitHubComments(payload).map((comment) => comment?.body);
}

/** All attacker-controllable text on a GitHub event, item first, then comments. */
export function extractGitHubScorableText(payload: Payload): string {
	return joinTexts([...gitHubItemParts(payload), ...gitHubCommentParts(payload)]);
}

/**
 * Render a `webhook.received` payload body using the exact same serialization
 * that `{{CUE_WEBHOOK_BODY}}` injects into agent prompts (`cue-template-context-builder.ts`).
 *
 * Scoring and template rendering MUST share this representation so no extra
 * object keys, reordered fields, or unscanned tail bytes ever reach an agent.
 */
export function renderWebhookBodyText(payload: Payload): string {
	const body = payload.body;
	if (body === null || body === undefined) {
		return typeof payload.raw_body === 'string' ? payload.raw_body : '';
	}
	if (typeof body === 'string') {
		return body;
	}
	try {
		return JSON.stringify(body, null, 2);
	} catch {
		return typeof payload.raw_body === 'string' ? payload.raw_body : '';
	}
}

/**
 * Extract the exact rendered text on a `webhook.received` delivery that
 * `{{CUE_WEBHOOK_BODY}}` will inject into the agent prompt.
 *
 * Scores the exact serialized representation (including all keys in original
 * order for GitHub-shaped and non-GitHub JSON objects alike) so no unscanned
 * keys or reordered fields can bypass the check (F-04).
 */
export function extractWebhookScorableText(payload: Payload): string {
	const rendered = renderWebhookBodyText(payload);
	const trimmed = rendered.trim();
	return trimmed === '' || trimmed === '{}' || trimmed === '[]' ? '' : rendered;
}

/** `owner/repo#412` for a GitHub event. */
export function describeGitHubItem(payload: Payload): string {
	const repo = typeof payload.repo === 'string' ? payload.repo : 'unknown-repo';
	return `${repo}#${String(payload.number ?? '?')}`;
}

/** `owner/repo#412` for a GitHub delivery, the subscription name when the payload names no repo. */
export function describeWebhookItem(payload: Payload, subscriptionName: string): string {
	const body = asRecord(payload.body);
	const repo = nonBlankString(asRecord(body?.repository)?.full_name) ?? subscriptionName;
	const number = asRecord(body?.pull_request)?.number || asRecord(body?.issue)?.number || '?';
	return `${repo}#${String(number)}`;
}

/** The delivery's browser link, for a notice's click action. */
export function webhookItemUrl(payload: Payload): string | null {
	const body = asRecord(payload.body);
	return (
		nonBlankString(asRecord(body?.pull_request)?.html_url) ??
		nonBlankString(asRecord(body?.issue)?.html_url) ??
		nonBlankString(asRecord(body?.review)?.html_url) ??
		nonBlankString(asRecord(body?.comment)?.html_url)
	);
}

/** How a person finds the item an event is about. */
export function describeCueEventItem(
	event: Pick<CueEvent, 'type' | 'payload'>,
	subscriptionName: string
): { itemRef: string; url: string | null } {
	const { type, payload } = event;
	if (type === 'webhook.received') {
		return {
			itemRef: describeWebhookItem(payload, subscriptionName),
			url: webhookItemUrl(payload),
		};
	}
	if (isCueGitHubEventType(type)) {
		return { itemRef: describeGitHubItem(payload), url: nonBlankString(payload.url) };
	}
	return { itemRef: nonBlankString(payload.filename) ?? `${type} event`, url: null };
}

/** One piece of outside text, named the way a notice names it. */
export interface CueOutsideText {
	/** A stable id. A template variable's name when the piece is one. */
	variable: string;
	/** What the text is, in plain words, as it follows "The". */
	description: string;
	/** The text as it came. What a decision is bound to, and what a person reads. */
	text: string;
	/**
	 * The text as a classifier reads it, when that is not `text`. Read it through
	 * {@link cueOutsideScoredText}. Never hash, store or show it.
	 */
	scoredText?: string;
	/** Set when the piece must not be given a score: why nothing can vouch for it. */
	unscorable?: string;
	/** The name of the review bot that wrote all of it, verified by GitHub. */
	reviewBot?: string;
}

/** What a scorer is given for one piece. */
export function cueOutsideScoredText(piece: Pick<CueOutsideText, 'text' | 'scoredText'>): string {
	return piece.scoredText ?? piece.text;
}

/**
 * Fields as one piece's text, with the copy a classifier reads when unwrapping
 * their layout markup changes them. One odd field leaves the whole piece raw.
 */
function markupPieceText(parts: readonly unknown[]): Pick<CueOutsideText, 'text' | 'scoredText'> {
	const text = joinTexts(parts);
	const unwrapped: string[] = [];
	for (const part of parts) {
		const raw = nonBlankString(part);
		if (raw === null) continue;
		const plain = unwrapLayoutMarkup(raw);
		if (plain === null) return { text };
		unwrapped.push(plain);
	}
	const scoredText = joinTexts(unwrapped);
	return scoredText === '' || scoredText === text ? { text } : { text, scoredText };
}

/** Shorter hidden comments (`<!-- end -->`) hold no instruction. */
const MIN_HIDDEN_COMMENT_CHARS = 12;

/**
 * How many different hidden comments of one body are scored. Each is a model
 * run, so there is a limit. A body past it is not scored as clean: the rest are
 * one piece nothing can vouch for, and the event is held. Scoring them joined
 * would let padding dilute the one that matters.
 */
export const MAX_HIDDEN_COMMENTS = 32;

/** The different HTML comments in a markdown text. One left open hides the rest of the text. */
function extractHiddenComments(text: string): string[] {
	const found = new Set<string>();
	for (const match of text.matchAll(/<!--([\s\S]*?)(?:-->|$)/g)) {
		const inner = match[1].trim();
		if (inner.length >= MIN_HIDDEN_COMMENT_CHARS) found.add(inner);
	}
	return [...found];
}

/** What a payload carries for an author GitHub did not name (a deleted account). */
const UNKNOWN_AUTHOR = 'unknown';

/** Whether a payload's author is the signed-in account. GitHub logins ignore case. */
function isOwnLogin(author: unknown, ownLogin: string | null): boolean {
	const name = nonBlankString(author)?.trim().toLowerCase();
	return name !== undefined && name !== UNKNOWN_AUTHOR && name === ownLogin?.trim().toLowerCase();
}

/**
 * The labels of the user's own item. Anyone who may triage the repository can
 * add one, so they are scored, and with the title and body left out they are
 * scored alone. A classifier reads them in a sentence: as a bare list, ordinary
 * labels (`blocking,high-priority,security`) score as an attack.
 */
function ownItemLabelText(payload: Payload): Pick<CueOutsideText, 'text' | 'scoredText'> {
	const text = joinTexts(gitHubLabelParts(payload));
	const names = new Set(
		text
			.split(/,|\n\n/)
			.map((name) => name.trim())
			.filter(Boolean)
	);
	return { text, scoredText: `This GitHub item has these labels: ${[...names].join(', ')}.` };
}

/** The pieces of the item: title, branch, body, labels, review. */
function gitHubItemTexts(payload: Payload, own: boolean): CueOutsideText[] {
	if (own) {
		return [
			{ variable: 'CUE_GH_ITEM', description: 'labels', ...ownItemLabelText(payload) },
			{
				variable: 'CUE_GH_ITEM',
				description: 'review',
				...markupPieceText(gitHubReviewParts(payload)),
			},
		];
	}
	return [
		{
			variable: 'CUE_GH_ITEM',
			description: 'title, branch and body',
			...markupPieceText(gitHubItemParts(payload)),
		},
	];
}

/**
 * New comments as pieces: what people wrote is one, and what each verified review
 * bot wrote is another. Only on github.com, whose account ids the bots have.
 */
function gitHubCommentTexts(
	payload: Payload,
	comments: ReadonlyArray<Payload | null>
): CueOutsideText[] {
	const onGitHubCom = gitHubItemHost(payload) === GITHUB_COM;
	const byBot = new Map<string | null, unknown[]>([[null, []]]);
	for (const comment of comments) {
		const bot = onGitHubCom && comment ? (verifiedReviewBot(comment)?.name ?? null) : null;
		const bodies = byBot.get(bot) ?? [];
		bodies.push(comment?.body);
		byBot.set(bot, bodies);
	}
	return [...byBot].map(([bot, bodies]) => ({
		variable: 'CUE_NEW_COMMENTS',
		description: bot ? `new ${bot} comments` : 'new comments',
		...markupPieceText(bodies),
		...(bot ? { reviewBot: bot } : {}),
	}));
}

/** A GitHub event's text, split by who wrote it. */
export interface CueGitHubTextSplit {
	/** What somebody else wrote, or may have written: the pieces to score. */
	outside: CueOutsideText[];
	/** What the signed-in account wrote, in plain words. Empty when it wrote nothing here. */
	own: string[];
}

/**
 * The text of a GitHub event in the pieces the local screen scores, without
 * what `ownLogin` wrote. `null` (nobody signed in, or the lookup failed) leaves
 * nothing out.
 *
 * Decided per piece. A contributor's comment on the user's pull request is
 * scored, and so is a contributor's pull request the user commented on. Labels
 * and a review body are scored whoever wrote the item: the payload does not say
 * who wrote them.
 *
 * Only for a `github.*` event. Its author fields are read from `gh` or from a
 * delivery whose signature was checked (`cue-github-items.ts` builds both). The
 * body of a `webhook.received` event is the sender's own claim, so it must
 * never be split this way.
 */
export function splitGitHubOutsideTexts(
	payload: Payload,
	ownLogin: string | null
): CueGitHubTextSplit {
	const ownItem = isOwnLogin(payload.author, ownLogin);
	const comments = gitHubComments(payload);
	const outsideComments = comments.filter((comment) => !isOwnLogin(comment?.author, ownLogin));
	const ownCommentCount = comments.length - outsideComments.length;

	const hidden = ownItem ? [] : extractHiddenComments(nonBlankString(payload.body) ?? '');
	const tooMany = hidden.slice(MAX_HIDDEN_COMMENTS);
	const outside = [
		...gitHubItemTexts(payload, ownItem),
		...hidden.slice(0, MAX_HIDDEN_COMMENTS).map((text) => ({
			variable: 'CUE_GH_HIDDEN_COMMENT',
			description: 'hidden comment in the body',
			text,
		})),
		...gitHubCommentTexts(payload, outsideComments),
		{
			variable: 'CUE_GH_HIDDEN_COMMENT',
			description: 'other hidden comments in the body',
			text: tooMany.join('\n\n'),
			unscorable: `The body hides ${hidden.length} comments, and the screen reads at most ${MAX_HIDDEN_COMMENTS}.`,
		},
	].filter((piece) => piece.text.trim() !== '');

	const own: string[] = [];
	if (ownItem && joinTexts([payload.title, payload.head_branch, payload.body]) !== '') {
		own.push('title, branch and body');
	}
	if (ownCommentCount > 0) own.push(formatCountNoun(ownCommentCount, 'new comment'));
	return { outside, own };
}

/**
 * The outside text of a GitHub event, in the pieces the local screen scores,
 * whoever wrote it. Read from the payload, so it covers what an agent can look
 * up from the item number as well as what a template substitutes. Empty for the
 * synthetic payload of a manual trigger.
 */
export function collectGitHubOutsideTexts(payload: Payload): CueOutsideText[] {
	return splitGitHubOutsideTexts(payload, null).outside;
}

const GITHUB_COM = 'github.com';

/** The GitHub host an item lives on, from its link. A login means nothing without one. */
export function gitHubItemHost(payload: Payload): string | null {
	const url = nonBlankString(payload.url);
	if (!url) return null;
	try {
		const { protocol, host } = new URL(url);
		return protocol === 'https:' ? host : null;
	} catch {
		return null;
	}
}

/**
 * The `owner/repo` an item on github.com lives in, from its link. Null on any
 * other host: "public" there means public inside somebody's company.
 */
export function gitHubComRepo(payload: Payload): string | null {
	if (gitHubItemHost(payload) !== GITHUB_COM) return null;
	const match = /^\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/\d+/.exec(
		new URL(String(payload.url)).pathname
	);
	return match ? match[1] : null;
}
