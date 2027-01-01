import { describe, expect, it } from 'vitest';
import { buildSignInHostRows } from '../../../renderer/utils/signInHostList';
import {
	signInTargetKey,
	type HostSignInState,
	type HostSignInStatus,
	type SignInTarget,
} from '../../../shared/hostSignIn';

const ACCOUNTS = [
	{ toolType: 'claude-code', account: '.claude' },
	{ toolType: 'codex', account: '.codex' },
] as const;

/** The row of one host whose Claude and Codex pairs are in these states. */
function rowFor(
	states: Array<HostSignInState | undefined>,
	view: { asking?: boolean; answered?: boolean; problem?: string } = {}
) {
	const statuses = new Map<string, HostSignInStatus>();
	const targets = states.map((state, index): SignInTarget => {
		const target = { ...ACCOUNTS[index], remoteId: 'a' };
		if (state) statuses.set(signInTargetKey(target), { ...target, state });
		return target;
	});
	const [row] = buildSignInHostRows(
		{ accounts: [...ACCOUNTS], hosts: [{ remoteId: 'a', name: 'devbox' }], targets },
		{
			statuses,
			asking: new Set(view.asking ? ['a'] : []),
			answered: new Set(view.answered === false ? [] : ['a']),
			problems: new Map(view.problem ? [['a', view.problem]] : []),
		}
	);
	return row;
}

describe('buildSignInHostRows', () => {
	it('puts a host that needs one login first, even when it has another', () => {
		const row = rowFor(['signed-out', 'signed-in']);
		expect(row.group).toBe('needs-login');
		expect(row.due).toEqual([{ toolType: 'claude-code', account: '.claude', remoteId: 'a' }]);
	});

	it.each<[HostSignInState, string]>([
		['signed-in', 'signed-in'],
		['token', 'signed-in'],
		['keychain-locked', 'signed-in'],
		['unknown', 'signed-in'],
		['token-exposed', 'needs-login'],
		['not-installed', 'needs-login'],
		['not-set-up', 'needs-login'],
	])('groups a host whose only account is %s under %s', (state, group) => {
		expect(rowFor([state]).group).toBe(group);
	});

	it('offers only the accounts that are not turned on', () => {
		expect(rowFor(['signed-in']).available).toEqual([ACCOUNTS[1]]);
		expect(rowFor([]).group).toBe('no-accounts');
	});

	it('keeps a host in its group while it is asked again', () => {
		expect(rowFor(['signed-in'], { asking: true }).group).toBe('signed-in');
		expect(rowFor([undefined], { asking: true, answered: false }).group).toBe('asking');
	});

	it('never calls a host without an answer empty', () => {
		expect(rowFor([], { problem: 'Connection refused' })).toMatchObject({
			group: 'no-answer',
			problem: 'Connection refused',
		});
		expect(rowFor([], { answered: false }).group).toBe('no-answer');
	});
});
