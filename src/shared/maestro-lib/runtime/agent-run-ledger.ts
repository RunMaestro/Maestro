/**
 * The agent runs a host has in hand (`client/agent-run.ts`), for both host kinds.
 *
 * Each run is known by the asker key it was asked with, and asking for a known key joins that run
 * instead of starting another: a machine that went to sleep mid-run asks again when it wakes and
 * gets the answer, and the prompt never runs twice. A finished run is kept for a day for that.
 *
 * A cancel can arrive before the ask it ends (the ask first checks the host's capabilities), so a
 * cancel of an unknown key is remembered: the ask that follows starts nothing.
 */

import { clampAgentRunTimeout, type AgentRunRequest } from '../client/agent-run';
import type { ClientResult, ConsultAnswer } from '../client/types';
import { admitTurnImages } from '../launch/image-delivery';
import { fail } from './result';

const METHOD = 'consults.ask' as const;
/** How long a finished run answers a second ask, and how many are kept. */
const KEEP_FINISHED_MS = 24 * 60 * 60_000;
const MAX_FINISHED = 200;
/** How much text the finished answers may hold together: a shell command's output is up to 1 MB. */
const MAX_KEPT_ANSWER_CHARS = 8 * 1024 * 1024;

export interface AgentRunAsk extends AgentRunRequest {
	/** The asker key naming the run. */
	runKey: string;
	agentId: string;
	prompt: string;
	timeoutMs?: number;
}

export interface AgentRunLedgerOptions {
	/** Run the turn to its end. `signal` aborts on a cancel, the timeout (reason `TimeoutError`), and `dispose`. */
	start(ask: AgentRunAsk, signal: AbortSignal): Promise<ClientResult<ConsultAnswer>>;
	/** The agent's name, for the message of a run that was stopped or ran out of time. */
	nameOf?(agentId: string): string | undefined;
	now?(): number;
	/** Test seam: replaces the bounds on `timeoutMs`. */
	clampTimeout?: typeof clampAgentRunTimeout;
}

export interface AgentRunLedger {
	/** Start the run, or join it when its key is known. Never rejects. */
	ask(ask: AgentRunAsk): Promise<ClientResult<ConsultAnswer>>;
	/** Stop the run this key names. Answers how many were running (0 or 1). */
	cancel(runKey: string): number;
	inFlight(): number;
	/** Stop every run and refuse more. */
	dispose(): void;
}

interface Entry {
	agentId: string;
	controller: AbortController;
	/** Absent for a cancel that arrived before its ask. */
	answer?: Promise<ClientResult<ConsultAnswer>>;
	endedAt?: number;
	/** How much text a finished run's answer holds. */
	kept?: number;
}

function answerChars(answer: ClientResult<ConsultAnswer>): number {
	if (!answer.ok) return 0;
	const { answer: text, shell } = answer.value;
	return text.length + (shell ? shell.stdout.length + shell.stderr.length : 0);
}

export function createAgentRunLedger(options: AgentRunLedgerOptions): AgentRunLedger {
	const now = options.now ?? (() => Date.now());
	const clamp = options.clampTimeout ?? clampAgentRunTimeout;
	const entries = new Map<string, Entry>();
	let disposed = false;

	function prune(): void {
		const finished = [...entries].filter(([, entry]) => entry.endedAt !== undefined);
		const excess = finished.length - MAX_FINISHED;
		// Map order is ask order, so the first ones are the oldest.
		finished.forEach(([key, entry], index) => {
			if (index < excess || now() - (entry.endedAt ?? 0) > KEEP_FINISHED_MS) entries.delete(key);
		});
	}

	/**
	 * Let go of the answers that ended first while the finished ones hold too much together. Their
	 * keys stay known, so asking again never runs the prompt twice. The newest answer is kept
	 * whatever its size: its asker may be about to come back for it.
	 */
	function trimAnswers(): void {
		const holding = [...entries.values()]
			.filter((entry) => entry.kept)
			.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
		let total = holding.reduce((sum, entry) => sum + (entry.kept ?? 0), 0);
		for (const entry of holding.slice(0, -1)) {
			if (total <= MAX_KEPT_ANSWER_CHARS) return;
			total -= entry.kept ?? 0;
			entry.kept = 0;
			entry.answer = Promise.resolve(
				fail(METHOD, 'failed', 'The run ended, but the host no longer keeps its answer.')
			);
		}
	}

	async function run(ask: AgentRunAsk, entry: Entry): Promise<ClientResult<ConsultAnswer>> {
		const name = options.nameOf?.(ask.agentId) ?? ask.agentId;
		const timeoutMs = clamp(ask.timeoutMs, ask.shell !== undefined);
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			entry.controller.abort(new DOMException('The run ran out of time.', 'TimeoutError'));
		}, timeoutMs);
		timer.unref?.();
		try {
			const answer = await options.start(ask, entry.controller.signal);
			entry.kept = answerChars(answer);
			if (answer.ok) return answer;
			if (timedOut) {
				return fail(
					METHOD,
					'timeout',
					`${name} did not finish within ${Math.round(timeoutMs / 1000)}s and was stopped.`
				);
			}
			if (disposed) return fail(METHOD, 'failed', 'The host is closing.');
			if (entry.controller.signal.aborted) {
				return fail(METHOD, 'rejected', `The run of ${name} was stopped.`);
			}
			return answer;
		} catch (error) {
			return fail(METHOD, 'failed', error instanceof Error ? error.message : String(error));
		} finally {
			clearTimeout(timer);
			entry.endedAt = now();
			trimAnswers();
		}
	}

	return {
		async ask(ask) {
			prune();
			const known = entries.get(ask.runKey);
			if (known) {
				if (known.agentId && known.agentId !== ask.agentId) {
					return fail(METHOD, 'invalid', 'That run belongs to another agent.');
				}
				return known.answer ?? fail(METHOD, 'rejected', 'The run was stopped before it started.');
			}
			if (ask.attach) {
				return fail(
					METHOD,
					'not-found',
					'The host does not know this run (it may have restarted).'
				);
			}
			if (disposed) return fail(METHOD, 'failed', 'The host is closing.');
			const admitted = admitTurnImages(ask.images);
			if (!admitted.ok) return fail(METHOD, 'invalid', admitted.error);
			const entry: Entry = { agentId: ask.agentId, controller: new AbortController() };
			entries.set(ask.runKey, entry);
			entry.answer = run(ask, entry);
			return entry.answer;
		},
		cancel(runKey) {
			prune();
			const entry = entries.get(runKey);
			if (!entry) {
				entries.set(runKey, { agentId: '', controller: new AbortController(), endedAt: now() });
				return 0;
			}
			if (entry.endedAt !== undefined || entry.controller.signal.aborted) return 0;
			entry.controller.abort();
			return 1;
		},
		inFlight: () => [...entries.values()].filter((entry) => entry.endedAt === undefined).length,
		dispose() {
			disposed = true;
			for (const entry of entries.values()) {
				if (entry.endedAt === undefined) entry.controller.abort();
			}
		},
	};
}
