/**
 * Sign in Everywhere IPC: the `hostSignIn:*` channels behind the grid of
 * accounts and hosts. `maestro-cli account hosts` reaches the same service over
 * the WebSocket bridge (`messageHandlers/hostSignIn.ts`).
 *
 * Desktop only: `hostSignIn` is not in the web bridge's method inventory
 * (`bridgeDenyList.ts`), which leaves credential management out on purpose.
 */

import { ipcMain } from 'electron';
import { sendToInvoker } from '../../utils/safe-send';
import { createHandlerOpts, withErrorLogging, withIpcErrorLogging } from '../../utils/ipcHandler';
import {
	checkHostSignIns,
	findHostSignIns,
	getSignInOverview,
	setSignInTarget,
} from '../../host-sign-in';
import {
	HOST_SIGN_IN_ANSWER_CHANNEL,
	parseSignInTarget,
	parseSignInTargets,
	type SignInOverview,
	type SignInReport,
	type SignInSearch,
} from '../../../shared/hostSignIn';

const handlerOpts = createHandlerOpts('[HostSignIn]');

/** Register the `hostSignIn:*` channels. */
export function registerHostSignInHandlers(): void {
	ipcMain.handle(
		'hostSignIn:overview',
		withIpcErrorLogging(handlerOpts('overview'), async (): Promise<SignInOverview> => {
			return getSignInOverview();
		})
	);

	ipcMain.handle(
		'hostSignIn:check',
		withIpcErrorLogging(handlerOpts('check'), async (only?: unknown): Promise<SignInReport> => {
			return checkHostSignIns(only === undefined ? undefined : parseSignInTargets(only));
		})
	);

	// Each host's answer goes to the window that asked, as it arrives.
	ipcMain.handle('hostSignIn:find', (event) =>
		withErrorLogging(
			handlerOpts('find'),
			(): Promise<SignInSearch> =>
				findHostSignIns((answer) => sendToInvoker(event, HOST_SIGN_IN_ANSWER_CHANNEL, answer))
		)()
	);

	ipcMain.handle(
		'hostSignIn:setTarget',
		withIpcErrorLogging(
			handlerOpts('setTarget'),
			async (target: unknown, included: unknown): Promise<SignInOverview> => {
				const parsed = parseSignInTarget(target);
				if (!parsed) throw new Error('Not an account and host that can be signed in.');
				return setSignInTarget(parsed, included === true);
			}
		)
	);
}
