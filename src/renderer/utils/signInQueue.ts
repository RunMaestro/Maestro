/**
 * The order of work in Sign in Everywhere: one login at a time, each finished by
 * the host's own word that it is signed in, not by the login's exit code alone.
 */

import {
	HOST_SIGN_IN_LABELS,
	isHostSignedIn,
	type HostSignInStatus,
	type SignInTarget,
} from '../../shared/hostSignIn';

export type SignInQueuePhase =
	/** The login is on screen, waiting for the user. */
	| 'signing-in'
	/** The login ended well; the host is being asked. */
	| 'verifying'
	/** It did not work. Only the user moves the queue on: Retry, Skip or Stop. */
	| 'stuck';

export interface SignInQueue {
	targets: SignInTarget[];
	index: number;
	/** Counts logins started, so a retry gets a terminal of its own. */
	attempt: number;
	phase: SignInQueuePhase;
	/** Why the queue is stuck. */
	problem?: string;
}

export type SignInQueueAction =
	| { type: 'start'; targets: SignInTarget[] }
	| { type: 'login-ended'; exitCode: number }
	| { type: 'login-failed'; problem: string }
	| { type: 'verified'; status: HostSignInStatus | undefined }
	| { type: 'retry' }
	| { type: 'skip' }
	| { type: 'stop' };

function advance(queue: SignInQueue): SignInQueue | null {
	const index = queue.index + 1;
	if (index >= queue.targets.length) return null;
	return { targets: queue.targets, index, attempt: queue.attempt + 1, phase: 'signing-in' };
}

function stuck(queue: SignInQueue, problem: string): SignInQueue {
	return { ...queue, phase: 'stuck', problem };
}

function describeUnverified(status: HostSignInStatus | undefined): string {
	if (!status) return 'The host could not be asked whether the login worked.';
	if (status.state === 'other-account') {
		return `The host is now signed in as ${status.email ?? 'another account'}, not this account.`;
	}
	return `The login ended, but the host reports: ${HOST_SIGN_IN_LABELS[status.state]}.${status.detail ? ` ${status.detail}` : ''}`;
}

/** `null` is "no queue": nothing started, or every login is done. */
export function signInQueueReducer(
	queue: SignInQueue | null,
	action: SignInQueueAction
): SignInQueue | null {
	if (action.type === 'start') {
		return action.targets.length > 0
			? { targets: action.targets, index: 0, attempt: 0, phase: 'signing-in' }
			: queue;
	}
	if (!queue) return null;
	switch (action.type) {
		case 'login-ended':
			if (queue.phase !== 'signing-in') return queue;
			return action.exitCode === 0
				? { ...queue, phase: 'verifying' }
				: stuck(queue, `The login ended without signing in (exit code ${action.exitCode}).`);
		case 'login-failed':
			return queue.phase === 'signing-in' ? stuck(queue, action.problem) : queue;
		case 'verified':
			if (queue.phase !== 'verifying') return queue;
			return isHostSignedIn(action.status?.state)
				? advance(queue)
				: stuck(queue, describeUnverified(action.status));
		case 'retry':
			return {
				targets: queue.targets,
				index: queue.index,
				attempt: queue.attempt + 1,
				phase: 'signing-in',
			};
		case 'skip':
			return advance(queue);
		case 'stop':
			return null;
	}
}
