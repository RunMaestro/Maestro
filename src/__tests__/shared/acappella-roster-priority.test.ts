/**
 * @file acappella-roster-priority.test.ts
 *
 * Whatever routes a spoken request reads only the first agents of the roster in
 * full, so the one the request is about has to be among them, wherever it sits
 * in the fleet.
 */

import { describe, expect, it } from 'vitest';

import type { RosterAgent } from '../../shared/acappella/protocol';
import { prioritizeRoster } from '../../shared/acappella/roster-priority';

const agent = (sessionId: string, name: string): RosterAgent => ({
	sessionId,
	name,
	agentType: 'claude-code',
	cwd: `/repo/${sessionId}`,
	tabs: [],
});

const FLEET = [
	agent('a', 'Backend'),
	agent('b', 'Web'),
	agent('c', 'RunMaestro.ai'),
	agent('d', '🚧 Payments Gateway'),
	agent('e', 'Docs'),
];
const ids = (roster: RosterAgent[]) => roster.map(({ sessionId }) => sessionId).join('');

describe('prioritizeRoster', () => {
	it('puts named, on-screen, default and recalled agents first, and keeps every other one in order', () => {
		const ordered = prioritizeRoster(FLEET, {
			utterance: 'ask payments why the refund failed',
			activeAgentSessionId: 'e',
			defaultAgentSessionId: 'c',
			recallAgentSessionIds: ['b'],
		});
		expect(ids(ordered)).toBe('decba');
	});

	it.each([
		['a name said as two words', 'tell run maestro ai to deploy', 'c'],
		['a near miss from the recogniser', 'ask the bakend to run the tests', 'a'],
	])('finds %s', (_label, utterance, first) => {
		expect(prioritizeRoster(FLEET, { utterance })[0].sessionId).toBe(first);
	});

	it('leaves the order alone when nothing points anywhere', () => {
		expect(ids(prioritizeRoster(FLEET, { utterance: 'run it again' }))).toBe('abcde');
	});
});
