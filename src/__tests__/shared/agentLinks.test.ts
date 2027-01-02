import { describe, expect, it } from 'vitest';
import {
	findLinkedAgent,
	linkedRoster,
	parseAgentLinkCall,
	parseAgentLinkOutcome,
	parseAgentLinkState,
	type LinkedRosterAgent,
} from '../../shared/agentLinks';

describe('parseAgentLinkState', () => {
	it('drops a row whose id could carry text into a prompt or a shell, and bounds the rest', () => {
		const { agents } = parseAgentLinkState({
			on: true,
			agents: [
				{
					id: 'ok-1',
					name: ' Buil\u001b\nder ',
					toolType: 'codex',
					peerDescription: 'x'.repeat(5000),
				},
				{ id: '`; rm -rf ~', name: 'Bad' },
				{ id: '--force', name: 'Flag' },
				{ id: 'ok-2', name: '   ' },
				null,
			],
		});
		expect(agents.map(({ id, name }) => [id, name])).toEqual([['ok-1', 'Buil der']]);
		expect(agents[0].peerDescription!.length).toBeLessThan(1000);
	});

	it('reads anything but a plain yes as off, with no agents', () => {
		const agents = [{ id: 'a', name: 'A' }];
		expect(parseAgentLinkState({ on: 'true', agents })).toEqual({ on: false, agents: [] });
		expect(parseAgentLinkState({ on: false, agents })).toEqual({ on: false, agents: [] });
	});
});

describe('parseAgentLinkCall', () => {
	const call = {
		op: 'ask',
		agentId: 'a',
		text: 'hello',
		consultChain: { chainId: 'chain-under-test', depth: 2 },
	};
	it('takes a call only with a target, text and a consult chain', () => {
		expect(parseAgentLinkCall(call)).toEqual(call);
		for (const broken of [
			{ ...call, op: 'shell' },
			{ ...call, agentId: '' },
			{ ...call, text: '  ' },
			{ ...call, consultChain: undefined },
			undefined,
		]) {
			expect(parseAgentLinkCall(broken)).toBeTypeOf('string');
		}
	});
});

describe('parseAgentLinkOutcome', () => {
	it('keeps the lines of an answer and drops what a terminal would act on', () => {
		const answer = 'one\n\ttwo \u001b]52;c;AAAA\u0007three\u009b2J';
		expect(parseAgentLinkOutcome({ success: true, answer, error: '\u001b[31mno' })).toEqual({
			success: true,
			answer: 'one\n\ttwo ]52;c;AAAAthree2J',
			error: '[31mno',
		});
	});
});

describe('findLinkedAgent', () => {
	const row = (id: string, name: string, computer: string): LinkedRosterAgent => ({
		id,
		name,
		computer,
		linkId: computer,
		toolType: 'codex',
	});
	const agents = [
		row('11111111-aaaa', 'Builder', 'Desk'),
		row('11111111-bbbb', 'Writer', 'Desk'),
		row('22222222-cccc', 'Builder', 'Laptop'),
	];
	it('finds one agent by id, long prefix, or computer and name', () => {
		const idOf = (ref: string) => (findLinkedAgent(agents, ref) as LinkedRosterAgent)?.id;
		expect(idOf('11111111-bbbb')).toBe('11111111-bbbb');
		expect(idOf('22222222')).toBe('22222222-cccc');
		expect(idOf('laptop:builder')).toBe('22222222-cccc');
		expect(idOf('Desk:11111111-aaaa')).toBe('11111111-aaaa');
		// A bare name or a short prefix is a guess across computers.
		expect(findLinkedAgent(agents, 'Writer')).toBeUndefined();
		expect(findLinkedAgent(agents, '2222')).toBeUndefined();
	});
	it('names the candidates instead of choosing between them', () => {
		expect(findLinkedAgent(agents, '11111111')).toContain('Desk:11111111-bbbb (Writer)');
		// The same id on two computers is not a reason to pick the first.
		const copy = { ...agents[0], computer: 'Laptop' };
		expect(findLinkedAgent([agents[0], copy], '11111111-aaaa')).toContain('Laptop:11111111-aaaa');
		expect(findLinkedAgent([agents[0], copy], 'Laptop:11111111-aaaa')).toBe(copy);
	});
	it('lists an agent once when the two computers are paired both ways', () => {
		const agent = { id: 'a-1', name: 'Builder', toolType: 'codex' };
		const link = { computer: 'Desk', status: 'on' as const, agents: [agent] };
		const roster = linkedRoster([
			{ ...link, id: 'device' },
			{ ...link, id: 'station' },
			{ ...link, id: 'off', computer: 'Old', status: 'waiting' },
		]);
		expect(roster).toEqual([{ ...agent, computer: 'Desk', linkId: 'device' }]);
	});
});
