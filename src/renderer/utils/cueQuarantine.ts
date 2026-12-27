/**
 * What the Cue Dashboard shows for deliveries the prompt-injection check held.
 *
 * A block is stored once per subscription, so one pull request that two
 * automations watch is two blocks with the same text. The user judges the TEXT
 * once, so those blocks share a card; allowing or dismissing stays per
 * subscription, because that is the scope an override is recorded at.
 */

import type { CueSusFactorBlock } from '../../main/cue/cue-db';
import { CUE_HELD_ITEM_TTL_MS } from '../../shared/cue/policy-registry';

export interface CueQuarantineGroup {
	/** Stable identity of the held text: the item plus its content hash. */
	key: string;
	/** Newest first. Never empty. */
	blocks: CueSusFactorBlock[];
}

/** One piece of outside text on a held event, with its author and link when known. */
export interface CueQuarantineSection {
	label: string;
	text: string;
	author: string | null;
	url: string | null;
}

export interface CueQuarantineDetails {
	/** The pull request or issue title. */
	title: string | null;
	author: string | null;
	/** Every outside piece of the event. New comments first: they are what re-fires a trigger. */
	sections: CueQuarantineSection[];
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as UnknownRecord)
		: null;
}

function textOf(value: unknown): string | null {
	return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function labelNames(value: unknown): string | null {
	if (!Array.isArray(value)) return textOf(value);
	return textOf(
		value
			.map((entry) => textOf(entry) ?? textOf(asRecord(entry)?.name))
			.filter((name) => name !== null)
			.join(', ')
	);
}

/**
 * The blocks that still need a decision, one group per held text. Input order is
 * kept. A block older than the held-item limit leaves the list and stays blocked.
 */
export function groupOpenQuarantines(
	blocks: readonly CueSusFactorBlock[],
	nowMs: number
): CueQuarantineGroup[] {
	const groups = new Map<string, CueQuarantineGroup>();
	for (const block of blocks) {
		if (block.allowed || block.dismissed) continue;
		if (nowMs - block.blockedAt >= CUE_HELD_ITEM_TTL_MS) continue;
		const key = `${block.itemRef}:${block.contentHash}`;
		const group = groups.get(key);
		if (group) group.blocks.push(block);
		else groups.set(key, { key, blocks: [block] });
	}
	return [...groups.values()];
}

/**
 * Must cover every field `extractGitHubScorableText()` scores (main process): a
 * scored field missing here is text the user approves without seeing.
 */
function gitHubSections(payload: UnknownRecord): CueQuarantineSection[] {
	const sections: CueQuarantineSection[] = [];
	const add = (
		label: string,
		value: unknown,
		author: string | null = null,
		url: string | null = null
	) => {
		const text = textOf(value);
		if (text !== null) sections.push({ label, text, author, url });
	};

	const comments = Array.isArray(payload.new_comments) ? payload.new_comments : [];
	for (const entry of comments) {
		const comment = asRecord(entry);
		add('New comment', comment?.body, textOf(comment?.author), textOf(comment?.url));
	}
	add('Review', payload.review_body);
	add('Review', asRecord(payload.review)?.body);
	add('Title', payload.title);
	add('Description', payload.body, textOf(payload.author));
	add('Branch', payload.head_branch);
	const labels = labelNames(payload.labels);
	add('Labels', labels);
	if (payload.label !== labels) add('Label', payload.label);
	return sections;
}

function webhookSections(payload: UnknownRecord): CueQuarantineSection[] {
	const { body } = payload;
	const text =
		textOf(body) ??
		(body && typeof body === 'object' ? JSON.stringify(body, null, 2) : textOf(payload.raw_body));
	return text ? [{ label: 'Webhook body', text, author: null, url: null }] : [];
}

/** Read the stored event. Falls back to the raw event so there is always text to judge. */
export function readQuarantineDetails(block: CueSusFactorBlock): CueQuarantineDetails {
	const rawSection = (text: string): CueQuarantineSection => ({
		label: 'Event',
		text,
		author: null,
		url: null,
	});

	let event: UnknownRecord | null;
	try {
		event = asRecord(JSON.parse(block.eventJson));
	} catch {
		event = null;
	}
	if (!event) {
		return {
			title: null,
			author: null,
			sections: [rawSection(block.eventJson || block.itemRef)],
		};
	}

	const payload = asRecord(event.payload) ?? event;
	const isWebhook = block.eventType === 'webhook.received';
	const webhookBody = isWebhook ? asRecord(payload.body) : null;
	const webhookItem = asRecord(webhookBody?.pull_request) ?? asRecord(webhookBody?.issue);
	const sections = isWebhook ? webhookSections(payload) : gitHubSections(payload);
	return {
		title: textOf(webhookItem?.title) ?? textOf(payload.title),
		author: textOf(asRecord(webhookItem?.user)?.login) ?? textOf(payload.author),
		sections: sections.length > 0 ? sections : [rawSection(JSON.stringify(payload, null, 2))],
	};
}

/** Every section as one plain text, for a surface with a single text box. */
export function quarantineText(details: CueQuarantineDetails): string {
	return details.sections
		.map(({ label, author, text }) => `${label}${author ? ` (${author})` : ''}:\n${text}`)
		.join('\n\n');
}
