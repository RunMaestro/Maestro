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
 *     diluted below every usable threshold; alone it is not. Comments are left
 *     out of this, because review bots keep their own state in such blocks.
 */

import { CUE_GITHUB_EVENTS } from '../templateVariables';
import type { CueEvent } from './contracts';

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
function extractGitHubItemText(payload: Payload): string {
	const labels = extractLabelsText(payload.labels);
	return joinTexts([
		payload.title,
		payload.head_branch,
		labels,
		payload.label === labels ? null : payload.label,
		payload.body,
		payload.review_body,
		asRecord(payload.review)?.body,
	]);
}

/** The bodies of the comments that are new since the last event. */
function extractGitHubCommentText(payload: Payload): string {
	const comments = Array.isArray(payload.new_comments) ? payload.new_comments : [];
	return joinTexts(comments.map((comment) => asRecord(comment)?.body));
}

/** All attacker-controllable text on a GitHub event, item first, then comments. */
export function extractGitHubScorableText(payload: Payload): string {
	return joinTexts([extractGitHubItemText(payload), extractGitHubCommentText(payload)]);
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
	text: string;
}

/** Shorter hidden comments (`<!-- end -->`) hold no instruction. */
const MIN_HIDDEN_COMMENT_CHARS = 12;

/**
 * How many hidden comments are scored one by one. The rest are scored
 * together, so padding a body with comments cannot buy unlimited model runs.
 */
const MAX_SEPARATE_HIDDEN_COMMENTS = 6;

/** The HTML comments in a markdown text. One left open hides the rest of the text. */
function extractHiddenComments(text: string): string[] {
	const found = new Set<string>();
	for (const match of text.matchAll(/<!--([\s\S]*?)(?:-->|$)/g)) {
		const inner = match[1].trim();
		if (inner.length >= MIN_HIDDEN_COMMENT_CHARS) found.add(inner);
	}
	const comments = [...found];
	const rest = comments.slice(MAX_SEPARATE_HIDDEN_COMMENTS);
	return rest.length === 0
		? comments
		: [...comments.slice(0, MAX_SEPARATE_HIDDEN_COMMENTS), rest.join('\n\n')];
}

/**
 * The outside text of a GitHub event, in the pieces the local screen scores.
 * Read from the payload, so it covers what an agent can look up from the item
 * number as well as what a template substitutes. Empty for the synthetic
 * payload of a manual trigger.
 */
export function collectGitHubOutsideTexts(payload: Payload): CueOutsideText[] {
	return [
		{
			variable: 'CUE_GH_ITEM',
			description: 'title, branch and body',
			text: extractGitHubItemText(payload),
		},
		...extractHiddenComments(nonBlankString(payload.body) ?? '').map((text) => ({
			variable: 'CUE_GH_HIDDEN_COMMENT',
			description: 'hidden comment in the body',
			text,
		})),
		{
			variable: 'CUE_NEW_COMMENTS',
			description: 'new comments',
			text: extractGitHubCommentText(payload),
		},
	].filter((piece) => piece.text.trim() !== '');
}
