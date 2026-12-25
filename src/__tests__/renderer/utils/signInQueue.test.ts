import { describe, expect, it } from 'vitest';
import {
	signInQueueReducer,
	type SignInQueue,
	type SignInQueueAction,
} from '../../../renderer/utils/signInQueue';
import type { HostSignInState, SignInTarget } from '../../../shared/hostSignIn';

const target = (remoteId: string): SignInTarget => ({
	toolType: 'claude-code',
	account: '.claude',
	remoteId,
});
const verified = (state: HostSignInState): SignInQueueAction => ({
	type: 'verified',
	status: { ...target('a'), state },
});

function run(...actions: SignInQueueAction[]): SignInQueue | null {
	return actions.reduce(signInQueueReducer, null as SignInQueue | null);
}

const start: SignInQueueAction = { type: 'start', targets: [target('a'), target('b')] };
const endedWell: SignInQueueAction = { type: 'login-ended', exitCode: 0 };

describe('signInQueueReducer', () => {
	it('moves on only when the host says it is signed in, then ends', () => {
		expect(run(start, endedWell)).toMatchObject({ index: 0, phase: 'verifying' });
		expect(run(start, endedWell, verified('signed-in'))).toMatchObject({
			index: 1,
			attempt: 1,
			phase: 'signing-in',
		});
		expect(
			run(start, endedWell, verified('signed-in'), endedWell, verified('signed-in'))
		).toBeNull();
	});

	it('stops on a login that ended well but left the host signed out or on another account', () => {
		for (const state of ['signed-out', 'other-account', 'keychain-locked'] as const) {
			expect(run(start, endedWell, verified(state)), state).toMatchObject({
				index: 0,
				phase: 'stuck',
			});
		}
		expect(run(start, endedWell, { type: 'verified', status: undefined })?.phase).toBe('stuck');
	});

	it('holds a failed login for the user, and a retry gets a new terminal', () => {
		const failed = run(start, { type: 'login-ended', exitCode: 1 });
		expect(failed).toMatchObject({ index: 0, attempt: 0, phase: 'stuck' });
		const retried = signInQueueReducer(failed, { type: 'retry' });
		expect(retried).toMatchObject({ index: 0, attempt: 1, phase: 'signing-in' });
		expect(retried?.problem).toBeUndefined();
	});

	it('ignores an answer that arrives after the user skipped', () => {
		const skipped = run(start, endedWell, { type: 'skip' });
		expect(signInQueueReducer(skipped, verified('signed-in'))).toBe(skipped);
	});

	it('does not start on nothing, and stops on request', () => {
		expect(run({ type: 'start', targets: [] })).toBeNull();
		expect(run(start, { type: 'stop' })).toBeNull();
	});
});
