/**
 * Tests for src/shared/delegationSummary.ts: what a small model is shown, and
 * that its answer is matched to the right agent.
 */

import { describe, expect, it } from 'vitest';
import {
	boundDelegationSummaryInput,
	delegationSummaryReplySchema,
	formatDelegationSummaryInput,
	formatDelegationSummaryText,
	parseDelegationSummaryReply,
	type DelegationSummaryInput,
} from '../../shared/delegationSummary';

describe('boundDelegationSummaryInput', () => {
	it('keeps any number of long reports inside the context, and the end of each', () => {
		const input: DelegationSummaryInput = {
			requests: ['q'.repeat(9000), 'r'.repeat(9000)],
			agents: Array.from({ length: 12 }, (_, i) => ({
				name: `Agent ${i}`,
				handoffs: [
					{
						task: 't'.repeat(5000),
						status: 'completed' as const,
						report: `${'x'.repeat(5000)} DONE-${i}`,
					},
				],
			})),
			reply: 'y'.repeat(20_000),
		};
		const prompt = formatDelegationSummaryInput(boundDelegationSummaryInput(input));
		// 8,192 tokens, less the prompt file and the reply, at 3 characters each.
		expect(prompt.length).toBeLessThan(19_000);
		for (let i = 0; i < 12; i++) expect(prompt).toContain(`DONE-${i}`);
	});

	it('leaves a short cascade as it is', () => {
		const input: DelegationSummaryInput = {
			requests: ['Fix it'],
			agents: [{ name: 'A', handoffs: [{ task: 'Do', status: 'failed', report: 'No' }] }],
			reply: 'Not fixed.',
		};
		expect(boundDelegationSummaryInput(input)).toEqual(input);
	});
});

describe('parseDelegationSummaryReply', () => {
	it('reads each outcome by its key, whatever order the model wrote them in', () => {
		expect(delegationSummaryReplySchema(2)).toMatchObject({
			properties: { agents: { required: ['A1', 'A2'] } },
		});
		expect(
			parseDelegationSummaryReply(
				{
					agents: { A2: 'Second.', A1: ' First\n one. ' },
					summary: 'Done.',
					open: ['Approve', ''],
				},
				2
			)
		).toEqual({ summary: 'Done.', outcomes: ['First one.', 'Second.'], open: ['Approve'] });
	});

	it('keeps a summary whose agents or open list are missing', () => {
		expect(parseDelegationSummaryReply({ summary: 'Done.' }, 1)).toEqual({
			summary: 'Done.',
			outcomes: [undefined],
			open: [],
		});
	});

	it.each([null, 'Done.', [], {}, { summary: '  ', agents: {}, open: [] }])(
		'refuses %j',
		(value) => {
			expect(parseDelegationSummaryReply(value, 1)).toBeNull();
		}
	);
});

describe('formatDelegationSummaryText', () => {
	const agent = {
		sessionId: 'a',
		name: 'Backend',
		toolType: 'claude-code' as const,
		handoffs: 2,
		status: 'timeout' as const,
	};

	it('says everything the card shows, for search and the CLI', () => {
		const text = formatDelegationSummaryText({
			agents: [{ ...agent, outcome: 'Fixed the export.' }],
			durationMs: 65 * 60_000,
			summary: 'Export is fast.',
			open: ['Approve the draft.'],
		});
		expect(text).toContain('1 agent, 2 hand-offs, 1h 5m');
		expect(text).toContain('Export is fast.');
		expect(text).toContain('- **Backend** (timeout): Fixed the export.');
		expect(text).toContain('Needs you:\n- Approve the draft.');
	});

	it('gives the reason when no model wrote it', () => {
		expect(
			formatDelegationSummaryText({ agents: [agent], durationMs: 1000, problem: 'Not running.' })
		).toContain('No summary was written: Not running.');
	});
});
