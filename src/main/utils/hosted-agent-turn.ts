/**
 * One unattended turn of a hosted agent, run on the host that owns it (`agent-run`), for a feature
 * of this desktop that keeps the record itself: a Cue run, a group chat turn, a plugin turn, a
 * wizard turn, a grooming turn.
 *
 * Nothing starts here, ever: a host that cannot be reached, or is too old, is a failed turn that
 * says so. The host keeps working while this machine sleeps or its link is down, so an answer lost
 * on the way is asked for again (`attach`) once the host is back, never by running the prompt twice.
 */

import { generateUUID } from '../../shared/uuid';
import {
	agentRunAskerTabId,
	type AgentRunRequest,
	type ShellRunResult,
} from '../../shared/maestro-lib/client/agent-run';
import { liftedAgentRef, type LiftedToPointer } from '../../shared/maestro-lib/agents/lift-pointer';
import type { MirroredPeerAddress } from '../../shared/maestro-lib/client/peer-mirror';
import type { UsageStats } from '../../shared/types';
import { FEDERATION_NOT_RUNNING_MESSAGE } from '../../shared/federationCommands';
import { getPeerMirrorService } from '../federation/auto-state';
import type { PeerActionAnswer } from '../federation/peer-mirror-service';
import { logger } from './logger';

const LOG_CONTEXT = '[HostedAgentTurn]';

/** How often a lost answer is asked for again, and for how long after the link was seen down. */
const ATTACH_RETRY_MS = 5_000;
const ATTACH_WINDOW_MS = 10 * 60_000;
/** Past the host's own timeout, which is the one that should fire. */
const TIMEOUT_GRACE_MS = 30_000;

export interface HostedAgentTurn extends Omit<AgentRunRequest, 'attach'> {
	/** The local record of the agent, and where it is hosted (`hostedTurnRunner()` fills both). */
	agentId: string;
	pointer: LiftedToPointer;
	prompt: string;
	timeoutMs: number;
	/** Stops the turn on the host too. */
	signal?: AbortSignal;
}

export type HostedAgentTurnResult =
	| {
			status: 'completed';
			answer: string;
			agentSessionId?: string;
			usage?: UsageStats;
			/** How the command of a `shell` run ended, a non-zero exit and a timeout included. */
			shell?: ShellRunResult;
	  }
	/** `started`: the host may have run some of it. */
	| { status: 'failed' | 'timeout'; error: string; started: boolean }
	| { status: 'stopped'; started: boolean };

/** The peer mirror's address of the host a pointer names. */
export function hostedPeerAddress(pointer: LiftedToPointer): MirroredPeerAddress {
	const remoteId = pointer.stationRemoteId ?? pointer.hostRemoteId;
	return remoteId ? { remoteId } : pointer.peer;
}

type ActFailure = Extract<PeerActionAnswer, { ok: false }>;

/** Whether the ask reached the host, or may have, and only its answer is missing. */
function answerWasLost(answer: ActFailure, attaching: boolean): boolean {
	if (answer.notSent) return attaching;
	if (answer.code === 'timeout') return !attaching;
	return answer.code === 'host-lost' || answer.code === 'host-unavailable';
}

/** Whether a failed ask means the host had started the run. */
function hostStartedIt(answer: ActFailure, attaching: boolean): boolean {
	if (attaching) return true;
	return !answer.notSent && ['failed', 'rejected', 'timeout'].includes(answer.code ?? '');
}

export async function runHostedAgentTurn(turn: HostedAgentTurn): Promise<HostedAgentTurnResult> {
	const { agentId, pointer, prompt, timeoutMs, signal, images, ...request } = turn;
	const ref = liftedAgentRef({ liftedTo: pointer }) ?? pointer.peer;
	const peer = hostedPeerAddress(pointer);
	const runId = generateUUID();
	if (signal?.aborted) return { status: 'stopped', started: false };

	const askHost = async (attach: boolean, waitMs: number): Promise<PeerActionAnswer> => {
		const service = getPeerMirrorService();
		if (!service) {
			return {
				ok: false,
				notSent: true,
				error: FEDERATION_NOT_RUNNING_MESSAGE,
			};
		}
		return service.act(peer, pointer.agentId, {
			kind: 'agent-run',
			askerAgentId: agentId,
			runId,
			prompt,
			timeoutMs: waitMs,
			...request,
			// The host already holds the images of a run it is only asked to answer for.
			...(attach ? { attach: true } : images?.length ? { images } : {}),
		});
	};

	const stopOnHost = async (): Promise<void> => {
		try {
			const stopped = await getPeerMirrorService()?.act(peer, pointer.agentId, {
				kind: 'consult-cancel',
				asker: { agentId, tabId: agentRunAskerTabId(runId) },
			});
			if (stopped?.ok) return;
			logger.warn('A stopped turn may still run on its host', LOG_CONTEXT, {
				ref,
				error: stopped?.error ?? FEDERATION_NOT_RUNNING_MESSAGE,
			});
		} catch (error) {
			logger.warn('A stopped turn may still run on its host', LOG_CONTEXT, { ref, error });
		}
	};

	const follow = async (): Promise<HostedAgentTurnResult> => {
		const startedAt = Date.now();
		let lostAt: number | undefined;
		for (;;) {
			const attaching = lostAt !== undefined;
			const answer = await askHost(attaching, timeoutMs);
			if (answer.ok) {
				if (answer.result.kind !== 'agent-run') {
					return { status: 'failed', started: true, error: `${ref} gave an unexpected answer.` };
				}
				const { answer: said, agentSessionId, usage, shell } = answer.result;
				return {
					status: 'completed',
					answer: said,
					...(agentSessionId ? { agentSessionId } : {}),
					...(usage ? { usage } : {}),
					...(shell ? { shell } : {}),
				};
			}
			if (signal?.aborted) return { status: 'stopped', started: true };
			if (!answerWasLost(answer, attaching)) {
				const started = hostStartedIt(answer, attaching);
				return {
					status: answer.code === 'timeout' ? 'timeout' : 'failed',
					started,
					error: `${ref} did not ${started ? 'finish' : 'start'} this run. ${answer.error}`,
				};
			}
			// The window counts from when the link was seen down, so a laptop that slept past the
			// run's own timeout still gets the answer the host kept.
			lostAt ??= Date.now();
			const giveUpAt = Math.max(
				startedAt + timeoutMs + TIMEOUT_GRACE_MS,
				lostAt + ATTACH_WINDOW_MS
			);
			if (Date.now() >= giveUpAt) {
				return {
					status: 'failed',
					started: true,
					error: `The link to ${ref} dropped and the answer could not be read back. The run may have finished on the host. ${answer.error}`,
				};
			}
			await new Promise<void>((resolve) => {
				if (signal?.aborted) {
					resolve();
					return;
				}
				const onSleepAbort = () => {
					clearTimeout(timer);
					resolve();
				};
				const timer = setTimeout(() => {
					signal?.removeEventListener('abort', onSleepAbort);
					resolve();
				}, ATTACH_RETRY_MS);
				signal?.addEventListener('abort', onSleepAbort, { once: true });
			});
			if (signal?.aborted) return { status: 'stopped', started: true };
		}
	};

	// A Stop ends the wait even while an ask is out, whose answer then goes to nobody.
	let onAbort: (() => void) | undefined;
	const stopped = new Promise<'stopped'>((resolve) => {
		if (!signal) return;
		onAbort = () => resolve('stopped');
		signal.addEventListener('abort', onAbort, { once: true });
	});
	let outcome: HostedAgentTurnResult | 'stopped';
	try {
		outcome = await Promise.race([follow(), stopped]);
	} finally {
		if (signal && onAbort) signal.removeEventListener('abort', onAbort);
	}
	if (outcome !== 'stopped') return outcome;
	await stopOnHost();
	return { status: 'stopped', started: true };
}
