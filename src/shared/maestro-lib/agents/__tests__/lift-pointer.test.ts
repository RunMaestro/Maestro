/**
 * The lifted-agent pointer: a valid `liftedTo` refuses sends with a `peer:agentId` pointer, a
 * malformed one reads as "not lifted", and the process-owner lookup finds only lifted agents.
 */
import { describe, expect, it } from 'vitest';

import {
	hostedAgentsEnabled,
	HOSTED_TURN_ENV_VAR,
	hostedTurnEnv,
	hostedTurnTargetRefusal,
	liftBusyReason,
	liftedAgentRef,
	liftedOwnerOfProcess,
	liftedSendRefusal,
	liftedTokenSource,
	peerAgentRef,
	queueAfterLift,
	readLiftedTo,
	turnsRunOverSsh,
	withoutLiftedTokenSource,
} from '../lift-pointer';

const pointer = { peer: 'build-box', agentId: 'host-1', at: 1700000000000 };

describe('readLiftedTo', () => {
	it('returns a well-formed pointer', () => {
		expect(readLiftedTo(pointer)).toEqual(pointer);
	});

	it.each([
		['absent', undefined],
		['null', null],
		['a string', 'build-box:host-1'],
		['an empty peer', { ...pointer, peer: ' ' }],
		['a missing agent id', { peer: 'build-box', at: 1 }],
		['a non-number time', { ...pointer, at: '1700000000000' }],
		['a non-finite time', { ...pointer, at: Number.NaN }],
	])('reads %s as not lifted', (_label, value) => {
		expect(readLiftedTo(value)).toBeUndefined();
	});
});

describe('liftedSendRefusal', () => {
	it('refuses nothing while hosted agents are switched off, and reads the switch only when lifted', () => {
		expect(liftedSendRefusal({ name: 'Builder', liftedTo: pointer }, false)).toBeUndefined();
		let reads = 0;
		const read = () => {
			reads += 1;
			return false;
		};
		expect(liftedSendRefusal({ name: 'Builder', liftedTo: pointer }, read)).toBeUndefined();
		expect(liftedSendRefusal({ name: 'Local' }, read)).toBeUndefined();
		expect(reads).toBe(1);
	});

	it('reads the switch from settings: only true is on, absent or false is off (opt-in)', () => {
		expect(hostedAgentsEnabled(undefined)).toBe(false);
		expect(hostedAgentsEnabled(null)).toBe(false);
		expect(hostedAgentsEnabled({})).toBe(false);
		expect(hostedAgentsEnabled({ federationHostedAgents: true })).toBe(true);
		expect(hostedAgentsEnabled({ federationHostedAgents: false })).toBe(false);
	});

	it('is undefined for an agent that was not lifted', () => {
		expect(liftedSendRefusal({ name: 'Local' })).toBeUndefined();
	});

	it('names the agent, the peer and the peer:agentId target', () => {
		const message = liftedSendRefusal({ name: 'Builder', liftedTo: pointer });
		expect(message).toContain('"Builder"');
		expect(message).toContain('peer "build-box"');
		expect(message).toContain('Send to build-box:host-1 instead.');
	});

	it('works without a name', () => {
		expect(liftedSendRefusal({ liftedTo: pointer })).toMatch(/^This agent was moved/);
	});

	it('does not refuse on a malformed pointer', () => {
		expect(liftedSendRefusal({ name: 'X', liftedTo: { peer: 'p' } })).toBeUndefined();
	});
});

describe('liftedAgentRef / peerAgentRef', () => {
	it('formats peer:agentId', () => {
		expect(peerAgentRef('build-box', 'host-1')).toBe('build-box:host-1');
		expect(liftedAgentRef({ liftedTo: pointer })).toBe('build-box:host-1');
		expect(liftedAgentRef({})).toBeUndefined();
	});
});

describe('liftedOwnerOfProcess', () => {
	const lifted = { id: 'a1b2c3d4-0000-4000-8000-000000000001', liftedTo: pointer };
	const local = { id: 'a1b2c3d4-0000-4000-8000-000000000002' };
	const agents = [local, lifted];

	it('finds the lifted owner of an AI tab, batch, or bare process id', () => {
		expect(liftedOwnerOfProcess(agents, `${lifted.id}-ai-tab1`)).toBe(lifted);
		expect(liftedOwnerOfProcess(agents, `${lifted.id}-batch-123`)).toBe(lifted);
		expect(liftedOwnerOfProcess(agents, lifted.id)).toBe(lifted);
	});

	it('ignores agents that were not lifted, and unrelated ids', () => {
		expect(liftedOwnerOfProcess(agents, `${local.id}-ai-tab1`)).toBeUndefined();
		expect(liftedOwnerOfProcess(agents, 'group-chat-xyz-moderator')).toBeUndefined();
	});

	it('skips null entries a hand-edited store can hold', () => {
		const withNull = [null, lifted] as unknown as Array<typeof lifted>;
		expect(liftedOwnerOfProcess(withNull, `${lifted.id}-ai-t`)).toBe(lifted);
	});
});

describe('liftBusyReason', () => {
	it('is null when no tab and not the agent is busy', () => {
		expect(
			liftBusyReason({ name: 'Docs', state: 'idle', aiTabs: [{ id: 't1', state: 'idle' }] })
		).toBeNull();
	});

	it('names the busy tab, by name or by id', () => {
		expect(
			liftBusyReason({ name: 'Docs', aiTabs: [{ id: 't1', name: 'Main', state: 'busy' }] })
		).toContain('tab "Main"');
		expect(liftBusyReason({ name: 'Docs', aiTabs: [{ id: 't1', state: 'busy' }] })).toContain(
			'tab t1'
		);
	});

	it('counts the agent state when no tab says busy', () => {
		expect(liftBusyReason({ name: 'Docs', state: 'busy', aiTabs: [] })).toContain('"Docs" is busy');
	});
});

describe('hostedTurnTargetRefusal', () => {
	it('says nothing outside a hosted turn', () => {
		expect(hostedTurnTargetRefusal('laptop-agent', {})).toBeUndefined();
	});

	it("names the target and why a hosted agent's turn cannot reach it", () => {
		const refusal = hostedTurnTargetRefusal('laptop-agent', { [HOSTED_TURN_ENV_VAR]: '1' });
		expect(refusal).toContain('"laptop-agent" is not an agent on this host');
		expect(refusal).toContain('to agents on the same host');
		expect(refusal).toContain('Federation peers set up on this host');
	});
});

describe('hostedTurnEnv', () => {
	it('is the one marker both hosts stamp, and the refusal reads it', () => {
		expect(hostedTurnEnv()).toEqual({ MAESTRO_HOSTED_TURN: '1' });
		expect(hostedTurnTargetRefusal('laptop-agent', hostedTurnEnv())).toBeDefined();
	});
});

describe('the token source a lift writes', () => {
	const tui = { enableMaestroP: true, maestroPMode: 'interactive' } as const;
	const api = { enableMaestroP: false, maestroPMode: 'dynamic' } as const;

	it('is what an unset Claude agent ran over SSH, and nothing for any other agent', () => {
		expect(liftedTokenSource({ toolType: 'claude-code' })).toEqual(tui);
		expect(liftedTokenSource({ toolType: 'claude-code' }, true)).toEqual(tui);
		expect(liftedTokenSource({ toolType: 'claude-code' }, false)).toEqual(api);
		expect(liftedTokenSource({ toolType: 'codex' })).toBeUndefined();
		expect(liftedTokenSource({ toolType: 'claude-code', enableMaestroP: false })).toBeUndefined();
	});

	it('is read back from a stored pointer, and dropped when malformed', () => {
		expect(readLiftedTo({ ...pointer, tokenSource: tui })).toEqual({
			...pointer,
			tokenSource: tui,
		});
		expect(readLiftedTo({ ...pointer, tokenSource: { enableMaestroP: true } })).toEqual(pointer);
	});

	it('comes off again on the way home, unless it was changed since', () => {
		const liftedTo = { ...pointer, tokenSource: tui };
		expect(withoutLiftedTokenSource({ id: 'a', ...tui, liftedTo })).toEqual({ id: 'a', liftedTo });
		const changed = { id: 'a', ...api, liftedTo };
		expect(withoutLiftedTokenSource(changed)).toEqual(changed);
		const chosen = { id: 'a', ...tui, liftedTo: pointer };
		expect(withoutLiftedTokenSource(chosen)).toEqual(chosen);
	});
});

describe('turnsRunOverSsh', () => {
	const ssh = { sessionSshRemoteConfig: { enabled: true } };

	it.each([
		['a plain SSH agent', ssh, true, true],
		['a hosted agent', { ...ssh, liftedTo: pointer }, true, false],
		['a hosted agent while hosting is off', { ...ssh, liftedTo: pointer }, false, true],
		['a local agent', {}, true, false],
	])('%s', (_label, agent, hostingOn, expected) => {
		expect(turnsRunOverSsh(agent, hostingOn)).toBe(expected);
	});
});

describe('queueAfterLift', () => {
	it('drops what the host took, holds what it did not, and leaves the rest alone', () => {
		const queue = [{ id: 'took' }, { id: 'refused' }, { id: 'command' }, null];
		expect(queueAfterLift(queue, ['took'], ['refused'])).toEqual([
			{ id: 'refused', paused: true },
			{ id: 'command' },
			null,
		]);
	});
});
