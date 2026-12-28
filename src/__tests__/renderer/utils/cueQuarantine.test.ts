import { describe, expect, it } from 'vitest';
import type { CueSusFactorBlock } from '../../../main/cue/cue-db';
import { extractGitHubScorableText } from '../../../shared/cue/outside-text';
import { CUE_HELD_ITEM_TTL_MS } from '../../../shared/cue/policy-registry';
import {
	groupOpenQuarantines,
	leadQuarantineBlock,
	quarantineText,
	readQuarantineDetails,
} from '../../../renderer/utils/cueQuarantine';

function block(overrides: Partial<CueSusFactorBlock> = {}): CueSusFactorBlock {
	return {
		contentHash: 'hash-1',
		subscriptionId: 'sub-1',
		sessionId: 'agent-1',
		detector: 'susfactor',
		outcome: 'blocked',
		reason: null,
		subscriptionName: 'pr-replies',
		eventType: 'github.pull_request',
		itemRef: 'acme/repo#7',
		url: 'https://github.com/acme/repo/pull/7',
		score: 0.99,
		threshold: 0.8,
		eventJson: '{}',
		blockedAt: 1,
		notified: true,
		allowed: false,
		allowedAt: null,
		policyReceiptId: null,
		allowedBy: null,
		allowedReason: null,
		dismissed: false,
		dismissedAt: null,
		dismissedBy: null,
		...overrides,
	};
}

describe('groupOpenQuarantines', () => {
	it('groups the same text across automations and drops resolved blocks', () => {
		const groups = groupOpenQuarantines(
			[
				block({ subscriptionId: 'a' }),
				block({ subscriptionId: 'b' }),
				block({ subscriptionId: 'c', dismissed: true }),
				block({ subscriptionId: 'a', contentHash: 'hash-2' }),
				block({ subscriptionId: 'a', itemRef: 'acme/repo#8' }),
			],
			1
		);
		expect(groups.map((g) => g.blocks.map((b) => b.subscriptionId))).toEqual([
			['a', 'b'],
			['a'],
			['a'],
		]);
	});

	it('drops a text nobody answered within the held-item limit', () => {
		const held = [block({ blockedAt: 1_000 })];
		expect(groupOpenQuarantines(held, 1_000 + CUE_HELD_ITEM_TTL_MS - 1)).toHaveLength(1);
		expect(groupOpenQuarantines(held, 1_000 + CUE_HELD_ITEM_TTL_MS)).toEqual([]);
	});
});

describe('leadQuarantineBlock', () => {
	const held = block({ subscriptionId: 'a', outcome: 'held', score: null });

	it('lets a scored delivery speak for the card over a newer held one', () => {
		const scored = block({ subscriptionId: 'b' });
		expect(leadQuarantineBlock({ key: 'k', blocks: [held, scored] })).toBe(scored);
	});

	it('is the newest delivery when nothing could score the text', () => {
		const older = block({ subscriptionId: 'b', outcome: 'held', score: null });
		expect(leadQuarantineBlock({ key: 'k', blocks: [held, older] })).toBe(held);
	});
});

describe('readQuarantineDetails', () => {
	it('shows every field the check scored, new comments first', () => {
		const payload = {
			title: 'the title',
			author: 'octocat',
			head_branch: 'the-branch',
			labels: [{ name: 'label-a' }, 'label-b'],
			label: 'label-c',
			body: 'the description',
			review_body: 'review one',
			review: { body: 'review two' },
			new_comments: [{ author: 'bot', body: 'the comment', url: 'https://github.com/c/1' }],
		};
		const details = readQuarantineDetails(block({ eventJson: JSON.stringify({ payload }) }));

		expect(details).toMatchObject({ title: 'the title', author: 'octocat' });
		expect(details.sections[0]).toEqual({
			label: 'New comment',
			text: 'the comment',
			author: 'bot',
			url: 'https://github.com/c/1',
		});
		const shown = quarantineText(details);
		for (const scored of extractGitHubScorableText(payload).split('\n\n')) {
			expect(shown).toContain(scored);
		}
	});

	it('shows the whole webhook body and names the item inside it', () => {
		const body = { issue: { title: 'Bug', user: { login: 'octocat' } }, extra: 'smuggled' };
		const details = readQuarantineDetails(
			block({ eventType: 'webhook.received', eventJson: JSON.stringify({ payload: { body } }) })
		);
		expect(details).toMatchObject({ title: 'Bug', author: 'octocat' });
		expect(details.sections.map((s) => s.text)).toEqual([JSON.stringify(body, null, 2)]);
	});

	it('falls back to the raw event when it cannot be read', () => {
		expect(readQuarantineDetails(block({ eventJson: 'not json' })).sections[0].text).toBe(
			'not json'
		);
	});
});
