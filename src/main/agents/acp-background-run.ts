/**
 * Runs one background turn of an `acp` agent and waits for its end, for a caller that must know
 * how the turn ended and not only what it said (a Cue run). `planAcpBackgroundTurn()` plans it.
 */

import { acpTimeoutMessage } from '../../shared/maestro-lib/harness/acp/failure';
import { addUsageStats } from '../../shared/maestro-lib/streaming/usage-totals';
import type { AdditionalDirectory, AgentError, UsageStats } from '../../shared/types';
import type { ProcessManager } from '../process-manager';
import type { TurnSettlement } from '../process-manager/types';
import type { HostedAgentTurnResult } from '../utils/hosted-agent-turn';
import { planAcpBackgroundTurn, type AcpBackgroundTurnInput } from './acp-background-turn';

export interface AcpBackgroundRun extends AcpBackgroundTurnInput {
	isCueRun?: boolean;
	additionalDirectories?: AdditionalDirectory[];
	/** Wall clock. Zero is no limit. */
	timeoutMs: number;
	/** Stops the turn. */
	signal?: AbortSignal;
}

/** The same answer as a turn on an agent's host gives, so one caller can read both. */
export type AcpBackgroundRunResult = HostedAgentTurnResult;

export async function runAcpBackgroundTurn(
	processManager: Pick<ProcessManager, 'spawn' | 'kill' | 'on' | 'off'>,
	run: AcpBackgroundRun
): Promise<AcpBackgroundRunResult> {
	const { sessionId, signal, timeoutMs } = run;
	const planned = await planAcpBackgroundTurn({
		querySource: run.isCueRun ? 'cue' : 'auto',
		...run,
	});
	if (signal?.aborted) return { status: 'stopped', started: false };
	if (!planned.ok) return { status: 'failed', error: planned.error, started: false };

	const { promise, resolve } = Promise.withResolvers<AcpBackgroundRunResult>();
	let answer = '';
	let agentSessionId: string | undefined;
	let usage: UsageStats | undefined;
	let failure: string | undefined;
	let timer: NodeJS.Timeout | undefined;

	const onData = (id: string, text: string) => {
		if (id === sessionId) answer += text;
	};
	const onSessionId = (id: string, value: string) => {
		if (id === sessionId) agentSessionId = value;
	};
	const onUsage = (id: string, step: UsageStats) => {
		if (id === sessionId) usage = addUsageStats(usage, step);
	};
	const onAgentError = (id: string, error: AgentError) => {
		if (id === sessionId) failure ??= error.message;
	};
	const onExit = (id: string, code: number, _signal?: number, settlement?: TurnSettlement) => {
		if (id !== sessionId) return;
		// Stopped from outside this run, such as in the Process Monitor.
		if (settlement?.outcome === 'interrupted') {
			settle({ status: 'stopped', started: true });
		} else if (failure || code !== 0 || settlement?.outcome === 'crashed') {
			const error = failure ?? `The ACP agent ended with exit code ${code}.`;
			settle({ status: 'failed', error, started: true });
		} else {
			settle({ status: 'completed', answer, agentSessionId, usage });
		}
	};
	const settle = (result: AcpBackgroundRunResult) => {
		clearTimeout(timer);
		signal?.removeEventListener('abort', onAbort);
		processManager.off('data', onData);
		processManager.off('session-id', onSessionId);
		processManager.off('usage', onUsage);
		processManager.off('agent-error', onAgentError);
		processManager.off('exit', onExit);
		resolve(result);
	};
	/** Settle first: the exit that the kill causes must not answer for it. */
	const end = (result: AcpBackgroundRunResult) => {
		settle(result);
		processManager.kill(sessionId);
	};
	const onAbort = () => end({ status: 'stopped', started: true });

	// Before the spawn, because a refused launch reports its error while it returns.
	processManager.on('data', onData);
	processManager.on('session-id', onSessionId);
	processManager.on('usage', onUsage);
	processManager.on('agent-error', onAgentError);
	processManager.on('exit', onExit);
	signal?.addEventListener('abort', onAbort, { once: true });
	if (timeoutMs > 0) {
		timer = setTimeout(
			() =>
				end({
					status: 'timeout',
					error: acpTimeoutMessage(timeoutMs),
					started: true,
				}),
			timeoutMs
		);
	}

	try {
		const spawned = processManager.spawn({
			...planned.config,
			querySource: 'auto',
			isCueRun: run.isCueRun,
			sessionAdditionalDirectories: run.additionalDirectories,
		});
		if (!spawned.success) {
			const error = failure ?? spawned.error ?? 'The ACP agent could not be started.';
			settle({ status: 'failed', error, started: false });
		}
	} catch (error) {
		settle({ status: 'stopped', started: false });
		throw error;
	}
	return promise;
}
