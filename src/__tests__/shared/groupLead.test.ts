/**
 * @file groupLead.test.ts
 * @description The Group Lead rules: a lead is honored only while it is a
 * member, it is found without reading the fleet, and the surfaces that set one
 * refuse the same things.
 */

import { describe, it, expect } from 'vitest';
import {
	groupLeadId,
	groupLeadProblem,
	groupLedBy,
	resolveGroupLeads,
	withGroupLead,
} from '../../shared/groupLead';

const BACKEND = { id: 'backend', name: 'Backend', leadAgentId: 'bea' };
const AGENTS = [
	{ id: 'bea', name: 'Bea', groupId: 'backend' },
	{ id: 'bob', name: 'Bob', groupId: 'backend' },
	{ id: 'fay', name: 'Fay', groupId: 'frontend' },
	{ id: 'solo', name: 'Solo' },
];

describe('groupLeadId', () => {
	it('is the named agent while it is a member', () => {
		expect(groupLeadId(BACKEND, AGENTS)).toBe('bea');
	});

	it('is undefined when the group names no lead', () => {
		expect(groupLeadId({ id: 'backend', name: 'Backend' }, AGENTS)).toBeUndefined();
	});

	it('is undefined when the named agent left the group or is gone, never another member', () => {
		expect(groupLeadId({ ...BACKEND, leadAgentId: 'fay' }, AGENTS)).toBeUndefined();
		expect(groupLeadId({ ...BACKEND, leadAgentId: 'gone' }, AGENTS)).toBeUndefined();
	});
});

describe('resolveGroupLeads', () => {
	it('maps every live lead to its group and skips the rest', () => {
		const leads = resolveGroupLeads(
			[
				BACKEND,
				{ id: 'frontend', name: 'Frontend', leadAgentId: 'fay' },
				{ id: 'ops', name: 'Ops', leadAgentId: 'bob' },
			],
			AGENTS
		);
		expect([...leads.entries()].map(([id, group]) => [id, group.name])).toEqual([
			['bea', 'Backend'],
			['fay', 'Frontend'],
		]);
	});
});

describe('groupLedBy', () => {
	it('finds the group an agent leads from the agent and the group list alone', () => {
		expect(groupLedBy({ id: 'bea', groupId: 'backend' }, [BACKEND])?.name).toBe('Backend');
	});

	it('is undefined for a member that is not the lead, and for an agent in no group', () => {
		expect(groupLedBy({ id: 'bob', groupId: 'backend' }, [BACKEND])).toBeUndefined();
		expect(groupLedBy({ id: 'bea' }, [BACKEND])).toBeUndefined();
	});
});

describe('groupLeadProblem', () => {
	it('allows a member and allows no lead', () => {
		expect(groupLeadProblem(BACKEND, 'bob', AGENTS)).toBeUndefined();
		expect(groupLeadProblem(BACKEND, null, AGENTS)).toBeUndefined();
	});

	it('refuses an agent outside the group, and one that does not exist, by name', () => {
		expect(groupLeadProblem(BACKEND, 'fay', AGENTS)).toBe(
			"Fay is not in Backend. A group's lead must be one of its members."
		);
		expect(groupLeadProblem(BACKEND, 'gone', AGENTS)).toBe('Agent "gone" does not exist.');
	});
});

describe('withGroupLead', () => {
	it('sets, replaces and removes the lead without storing an empty field', () => {
		const none = { id: 'backend', name: 'Backend' };
		expect(withGroupLead(none, 'bea')).toEqual(BACKEND);
		expect(withGroupLead(BACKEND, 'bob')).toEqual({ ...BACKEND, leadAgentId: 'bob' });
		expect(withGroupLead(BACKEND, undefined)).toEqual(none);
		expect('leadAgentId' in withGroupLead(BACKEND, undefined)).toBe(false);
	});

	it('returns the same object when nothing changes', () => {
		expect(withGroupLead(BACKEND, 'bea')).toBe(BACKEND);
	});
});
