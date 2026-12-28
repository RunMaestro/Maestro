/** The agent modal contract: what a caller may send, and what goes back. */
import { describe, expect, it } from 'vitest';
import {
	agentModalAsks,
	agentModalFooter,
	agentModalNoticeText,
	agentModalTakesInput,
	formatAgentModalAnswer,
	parseAgentModalCommand,
	parseAgentModalResponse,
	type AgentModalRecord,
} from '../../shared/agentModal';

const report: AgentModalRecord = {
	id: 'r',
	title: 'Report',
	mode: 'blocks',
	blocks: [{ kind: 'text', content: 'Hi' }],
	size: 'md',
	actions: [],
	background: false,
	createdAt: 1,
	updatedAt: 1,
	status: 'open',
};
const field = { kind: 'field', name: 'a', type: 'text' } as const;
const open = (extra: Record<string, unknown>) =>
	parseAgentModalCommand({
		action: 'open',
		id: 'm',
		title: 'T',
		blocks: report.blocks,
		background: false,
		...extra,
	});

describe('parseAgentModalCommand', () => {
	it('makes the first button primary unless one says otherwise', () => {
		const parsed = open({
			actions: [
				{ id: 'go', label: 'Go' },
				{ id: 'skip', label: 'Skip' },
			],
		});
		expect(parsed.ok && 'content' in parsed.value && parsed.value.content.actions).toEqual([
			{ id: 'go', label: 'Go', tone: 'primary' },
			{ id: 'skip', label: 'Skip', tone: 'neutral' },
		]);
	});

	it.each([
		['no title', { title: undefined }],
		['no content', { blocks: undefined }],
		['two kinds of content', { html: '<p>x</p>' }],
		['an unknown block', { blocks: [{ kind: 'nope' }] }],
		['an unknown size', { size: 'huge' }],
		[
			'a button id used twice',
			{
				actions: [
					{ id: 'a', label: 'A' },
					{ id: 'a', label: 'B' },
				],
			},
		],
	])('refuses %s', (_name, extra) => {
		expect(open(extra).ok).toBe(false);
	});
});

describe('parseAgentModalResponse', () => {
	it('takes a submit or a dismiss and nothing else', () => {
		expect(parseAgentModalResponse({ kind: 'dismiss', values: { a: 1 } })).toEqual({
			kind: 'dismiss',
		});
		expect(parseAgentModalResponse({ kind: 'submit', action: 'go', values: { a: 1 } })).toEqual({
			kind: 'submit',
			action: 'go',
			values: { a: 1 },
		});
		for (const bad of [null, 'submit', { kind: 'close' }, { kind: 'submit', values: [1] }]) {
			expect(parseAgentModalResponse(bad)).toBeNull();
		}
	});
});

describe('what a modal asks', () => {
	it('is nothing for a report, which gets Done', () => {
		expect(agentModalAsks(report)).toBe(false);
		expect(agentModalFooter(report).map((action) => action.id)).toEqual(['done']);
	});

	it('is an answer for a form, even one nested in a layout', () => {
		const form = { ...report, blocks: [{ kind: 'group' as const, children: [field] }] };
		expect(agentModalAsks(form)).toBe(true);
		expect(agentModalFooter(form).map((action) => action.id)).toEqual(['submit']);
	});

	it('is an answer, but takes no input, when there are only buttons', () => {
		const choice = { ...report, actions: [{ id: 'go', label: 'Go', tone: 'primary' as const }] };
		expect(agentModalAsks(choice)).toBe(true);
		expect(agentModalTakesInput(choice)).toBe(false);
	});

	it('may be an answer for a page, which draws its own buttons', () => {
		const page = { ...report, mode: 'html' as const, blocks: undefined };
		expect(agentModalAsks(page)).toBe(true);
		expect(agentModalFooter(page)).toEqual([]);
	});
});

it('lists the ended modals only when asked, and reopens in front unless told not to', () => {
	const parse = (raw: Record<string, unknown>) => parseAgentModalCommand(raw);
	expect(parse({ action: 'list' })).toMatchObject({ value: { recent: false } });
	expect(parse({ action: 'list', recent: true })).toMatchObject({ value: { recent: true } });
	expect(parse({ action: 'reopen', id: 'm' })).toMatchObject({ value: { background: false } });
	expect(parse({ action: 'reopen' })).toMatchObject({ ok: false });
});

it('indents the answer, so a value with a code fence cannot break out of it', () => {
	const text = formatAgentModalAnswer({ ...report, action: 'go', values: { a: '```\nrm' } });
	expect(text).toContain('`go`');
	const body = text.split('\n').slice(2);
	expect(body.every((line) => line.startsWith('    '))).toBe(true);
});

describe('agentModalNoticeText', () => {
	it('does not put a period after a title that ends its own sentence', () => {
		expect(agentModalNoticeText('Release check')).toBe('Release check. Click to open it.');
		expect(agentModalNoticeText('How should it ship?')).toBe(
			'How should it ship? Click to open it.'
		);
	});
});
