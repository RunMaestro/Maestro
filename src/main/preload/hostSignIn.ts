/**
 * Preload API for Sign in Everywhere (`window.maestro.hostSignIn`).
 *
 * Mirrors the `hostSignIn:*` channels in `src/main/ipc/handlers/hostSignIn.ts`.
 * Desktop only: the web bridge refuses every one of them.
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import { HOST_SIGN_IN_ANSWER_CHANNEL } from '../../shared/hostSignIn';
import type {
	HostSignInAnswer,
	SignInOverview,
	SignInReport,
	SignInSearch,
	SignInTarget,
} from '../../shared/hostSignIn';

/** Creates the Sign in Everywhere API object for contextBridge exposure. */
export function createHostSignInApi() {
	return {
		/** Accounts, hosts, and the pairs that are turned on. Dials nothing. */
		overview: (): Promise<SignInOverview> => ipcRenderer.invoke('hostSignIn:overview'),
		/** Ask the hosts of the turned-on pairs, or only of `only`, about their logins. */
		check: (only?: SignInTarget[]): Promise<SignInReport> =>
			ipcRenderer.invoke('hostSignIn:check', only),
		/** Ask every enabled host which accounts it is signed in to, and turn those pairs on. */
		find: (): Promise<SignInSearch> => ipcRenderer.invoke('hostSignIn:find'),
		/** Each host's answer to `find`, as it arrives. Returns the unsubscribe. */
		onAnswer: (callback: (answer: HostSignInAnswer) => void): (() => void) =>
			subscribeIpc(HOST_SIGN_IN_ANSWER_CHANNEL, callback),
		setTarget: (target: SignInTarget, included: boolean): Promise<SignInOverview> =>
			ipcRenderer.invoke('hostSignIn:setTarget', target, included),
	};
}

export type HostSignInApi = ReturnType<typeof createHostSignInApi>;
