/**
 * One turn of a hosted agent for a feature that keeps its own record in this window (the inline
 * wizard): it runs on the agent's host, and this waits for the whole answer. Nothing streams.
 *
 * The host works on while this machine sleeps or its link is down, and main asks it for the answer
 * again when it is back (`main/utils/hosted-agent-turn.ts`), so a closed lid costs no turn. This
 * window has to stay open: the answer comes back to it alone.
 */

import type { HostedTurnRequest } from '../../main/federation/hosted-turn-jobs';
import {
	isBridgeNotSentError,
	isBridgeTransportError,
	waitForBridgeTransportReady,
} from '../../shared/bridgeError';
import { ipcErrorMessage } from '../../shared/serializeError';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import { generateId } from '../utils/ids';
import { logger } from '../utils/logger';
import { hostedTargetOf } from './hostedTurns';

export type HostedUnattendedAnswer =
	| { ok: true; answer: string; agentSessionId?: string }
	| { ok: false; error: string };

export interface HostedUnattendedTurn extends HostedTurnRequest {
	agentId: string;
	/** What `stopHostedUnattendedTurn()` names the turn by: one turn at a time per key. */
	key: string;
}

/** How long to wait before asking again over a browser's dropped socket. */
const RETRY_MS = 1_000;
const RECONNECT_WAIT_MS = 30_000;

/** How to stop each turn that is out, by its key. */
const running = new Map<string, () => void>();

/** Whether an agent's turns run on a Federation host right now. */
export function runsOnFederationHost(agentId: string | undefined): agentId is string {
	return !!agentId && !!hostedTargetOf(selectSessionById(agentId)(useSessionStore.getState()));
}

export async function runHostedUnattendedTurn(
	turn: HostedUnattendedTurn
): Promise<HostedUnattendedAnswer> {
	const { agentId, key, ...request } = turn;
	const api = window.maestro.federation;
	const turnId = generateId();
	let stopped = false;
	let endWait: (answer: HostedUnattendedAnswer) => void = () => {};
	const stop = new Promise<HostedUnattendedAnswer>((resolve) => {
		endWait = resolve;
	});
	const stopTurn = () => {
		stopped = true;
		// The wait ends now; the host is told behind it.
		endWait({ ok: false, error: 'The turn was stopped.' });
		void api
			.turnCancel(turnId)
			.catch((error) =>
				logger.warn('A stopped turn may still run on its host', '[HostedTurn]', { agentId, error })
			);
	};

	const follow = async (): Promise<HostedUnattendedAnswer> => {
		try {
			await api.turnStart(agentId, turnId, request);
		} catch (error) {
			// A browser that lost only the reply may still have started it: ask for the answer.
			if (!isBridgeTransportError(error) || isBridgeNotSentError(error)) {
				return { ok: false, error: ipcErrorMessage(error) };
			}
		}
		while (!stopped) {
			try {
				const turned = await api.turnWait(turnId);
				if (turned.status === 'running') continue;
				if (turned.status === 'completed') {
					const { answer, agentSessionId } = turned;
					return { ok: true, answer, ...(agentSessionId ? { agentSessionId } : {}) };
				}
				if (turned.status === 'unknown') {
					return { ok: false, error: 'Maestro no longer knows this turn. Send the message again.' };
				}
				return {
					ok: false,
					error: turned.status === 'stopped' ? 'The turn was stopped.' : turned.error,
				};
			} catch (error) {
				if (!isBridgeTransportError(error)) return { ok: false, error: ipcErrorMessage(error) };
				await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
				await waitForBridgeTransportReady(RECONNECT_WAIT_MS);
			}
		}
		return { ok: false, error: 'The turn was stopped.' };
	};

	running.set(key, stopTurn);
	try {
		return await Promise.race([follow(), stop]);
	} finally {
		if (running.get(key) === stopTurn) running.delete(key);
	}
}

/** Stop the turn out under `key`, on its host too. False when there is none. */
export function stopHostedUnattendedTurn(key: string): boolean {
	const stopTurn = running.get(key);
	stopTurn?.();
	return !!stopTurn;
}
