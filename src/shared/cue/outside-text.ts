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
 */

import { CUE_GITHUB_EVENTS } from '../templateVariables';
import type { CueEvent } from './contracts';
import { unwrapLayoutMarkup } from './layout-markup';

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

/**
 * The item itself: title, fork-controllable `head_branch`, `labels` / `label`,
 * body, and the review body of a `pull_request_review`. Repository identity,
 * author login, and URLs are left out.
 */
function gitHubItemParts(payload: Payload): unknown[] {
	const labels = extractLabelsText(payload.labels);
	return [
		payload.title,
		payload.head_branch,
		labels,
		payload.label === labels ? null : payload.label,
		payload.body,
		payload.review_body,
		asRecord(payload.review)?.body,
	];
}

/** The bodies of the comments that are new since the last event. */
function gitHubCommentParts(payload: Payload): unknown[] {
	const comments = Array.isArray(payload.new_comments) ? payload.new_comments : [];
	return comments.map((comment) => asRecord(comment)?.body);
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

/**
 * The outside text of a GitHub event, in the pieces the local screen scores.
 * Read from the payload, so it covers what an agent can look up from the item
 * number as well as what a template substitutes. Empty for the synthetic
 * payload of a manual trigger.
 */
export function collectGitHubOutsideTexts(payload: Payload): CueOutsideText[] {
	const hidden = extractHiddenComments(nonBlankString(payload.body) ?? '');
	const tooMany = hidden.slice(MAX_HIDDEN_COMMENTS);
	return [
		{
			variable: 'CUE_GH_ITEM',
			description: 'title, branch and body',
			...markupPieceText(gitHubItemParts(payload)),
		},
		...hidden.slice(0, MAX_HIDDEN_COMMENTS).map((text) => ({
			variable: 'CUE_GH_HIDDEN_COMMENT',
			description: 'hidden comment in the body',
			text,
		})),
		{
			variable: 'CUE_NEW_COMMENTS',
			description: 'new comments',
			...markupPieceText(gitHubCommentParts(payload)),
		},
		{
			variable: 'CUE_GH_HIDDEN_COMMENT',
			description: 'other hidden comments in the body',
			text: tooMany.join('\n\n'),
			unscorable: `The body hides ${hidden.length} comments, and the screen reads at most ${MAX_HIDDEN_COMMENTS}.`,
		},
	].filter((piece) => piece.text.trim() !== '');
}
