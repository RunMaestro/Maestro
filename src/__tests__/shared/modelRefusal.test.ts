/**
 * Tests for shared/modelRefusal - which Claude turns count as refused. The
 * event forms are the recorded ones (local transcripts, Claude Code 2.1.261 to
 * 2.1.352). The rule that matters: a refusal Claude recovers by itself is not one,
 * so nothing is reported before the turn ends.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
	claudeRefusalNoticeFrame,
	createClaudeRefusalTracker,
	parseClaudeRefusalMessage,
	type RefusalTracker,
} from '../../shared/modelRefusal';

const refused = (overrides: Record<string, unknown> = {}) => ({
	type: 'assistant',
	message: {
		id: 'msg_1',
		model: 'claude-opus-5-5',
		stop_reason: 'refusal',
		stop_details: { type: 'refusal', category: 'cyber', explanation: 'Flagged.' },
		...overrides,
	},
});
const reply = (id = 'msg_2', model = 'claude-opus-5-5') => ({
	type: 'assistant',
	message: { id, model, stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sure.' }] },
});
const result = (overrides: Record<string, unknown> = {}) => ({ type: 'result', ...overrides });

describe('parseClaudeRefusalMessage', () => {
	it('reads a refusal of any category', () => {
		expect(
			parseClaudeRefusalMessage(refused({ stop_details: { category: 'reasoning_extraction' } }))
		).toMatchObject({
			messageId: 'msg_1',
			model: 'claude-opus-5-5',
			category: 'reasoning_extraction',
		});
	});

	it('reads a refusal with no details, and names no model for a synthetic notice', () => {
		const parsed = parseClaudeRefusalMessage(
			refused({ model: '<synthetic>', stop_details: undefined })
		);
		expect(parsed).not.toBeNull();
		expect(parsed?.model).toBeUndefined();
		expect(parsed?.category).toBeUndefined();
	});

	it('never reads prose as a refusal', () => {
		expect(
			parseClaudeRefusalMessage({
				type: 'assistant',
				message: { stop_reason: 'end_turn', content: [{ type: 'text', text: "I can't do that." }] },
			})
		).toBeNull();
		for (const value of [null, undefined, 'refusal', [], { type: 'result' }]) {
			expect(parseClaudeRefusalMessage(value)).toBeNull();
		}
	});
});

describe('createClaudeRefusalTracker', () => {
	let tracker: RefusalTracker;
	const feed = (...events: unknown[]) => events.map((event) => tracker.observe(event));

	beforeEach(() => {
		tracker = createClaudeRefusalTracker();
	});

	it('reports a refused turn once, on its result', () => {
		expect(feed(refused(), refused(), result(), result())).toEqual([
			null,
			null,
			{ model: 'claude-opus-5-5', category: 'cyber', explanation: 'Flagged.' },
			null,
		]);
	});

	it('drops a refusal Claude recovered on its own fallback model', () => {
		expect(
			feed(
				refused(),
				{ type: 'system', subtype: 'model_refusal_fallback', original_model: 'claude-opus-5-5' },
				reply('msg_2', 'claude-sonnet-5-5'),
				result()
			)
		).toEqual([null, null, null, null]);
		// A reply alone is proof enough, with no notice from Claude Code.
		expect(feed(refused(), reply(), result())).toEqual([null, null, null]);
	});

	it('keeps the refusal through the other blocks of the same message and a synthetic notice', () => {
		const answers = feed(
			refused(),
			reply('msg_1'),
			{
				type: 'system',
				subtype: 'model_refusal_no_fallback',
				refused_user_message_uuid: 'user-uuid',
			},
			reply('msg_notice', '<synthetic>'),
			result({ is_error: true })
		);
		expect(answers.at(-1)).toEqual({
			model: 'claude-opus-5-5',
			category: 'cyber',
			explanation: 'Flagged.',
			userMessageId: 'user-uuid',
		});
	});

	it('reads the notice in the spelling Claude Code writes to disk', () => {
		const answers = feed(
			{
				type: 'system',
				subtype: 'model_refusal_no_fallback',
				originalModel: 'claude-opus-5-5',
				apiRefusalCategory: 'cyber',
				apiRefusalExplanation: 'Flagged.',
				refusedUserMessageUuid: 'user-uuid',
			},
			result()
		);
		expect(answers.at(-1)).toEqual({
			model: 'claude-opus-5-5',
			category: 'cyber',
			explanation: 'Flagged.',
			userMessageId: 'user-uuid',
		});
	});

	it('reports a result that is itself the only evidence', () => {
		expect(feed(result({ stop_reason: 'refusal' }))).toEqual([{}]);
	});

	it("ignores a subagent's refusal", () => {
		expect(feed({ ...refused(), parent_tool_use_id: 'toolu_1' }, result())).toEqual([null, null]);
	});

	it('starts each turn clean', () => {
		feed(refused(), result());
		expect(feed(reply(), result())).toEqual([null, null]);
	});
});

// A turn in the TUI, as Claude Code 2.1.357 wrote it: Opus 5.6 refused, the
// fallback Opus 4.8 refused too, and the turn ended as a bare API error.
describe('claudeRefusalNoticeFrame', () => {
	const row = (subtype: string, originalModel: string) => ({
		type: 'system',
		subtype,
		content: '',
		originalModel,
		apiRefusalCategory: 'cyber',
		apiRefusalExplanation: 'Flagged.',
		refusedUserMessageUuid: 'user-1',
	});

	it('carries a refusal the fallback model also gave through to the tracker', () => {
		const tracker = createClaudeRefusalTracker();
		const fallback = claudeRefusalNoticeFrame(row('model_refusal_fallback', 'claude-opus-5-6'));
		const gaveUp = claudeRefusalNoticeFrame(row('model_refusal_no_fallback', 'claude-opus-4-8'));

		expect(tracker.observe(fallback)).toBeNull();
		expect(tracker.observe(gaveUp)).toBeNull();
		expect(tracker.observe(result({ is_error: true, stop_reason: 'refusal' }))).toEqual({
			model: 'claude-opus-4-8',
			category: 'cyber',
			explanation: 'Flagged.',
			userMessageId: 'user-1',
		});
	});

	it('forwards no other row', () => {
		for (const other of [null, { type: 'system', subtype: 'informational' }, refused()]) {
			expect(claudeRefusalNoticeFrame(other)).toBeNull();
		}
	});
});
