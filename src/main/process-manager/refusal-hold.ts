/**
 * Side-steps a refusal of a turn that runs as a ProcessManager process and has no
 * chat tab: Auto Run, goal runs, consults, group chats.
 *
 * Whoever started such a turn listens to its process id and takes the first `exit`
 * for its end. So a refused turn's ending is held back, the next attempt starts
 * under the same id, and the listeners see one longer turn. What happens next is
 * decided by `maestro-lib/refusal/unattended.ts`.
 *
 * Held back: the answer, the error and the exit, because each of them settles the
 * turn. Everything else (thinking, tools, usage, the refusal's own record) goes on
 * live. The ending that was held is released when nothing follows it.
 */

import type {
	EndedAttempt,
	SideStepAttempt,
	UnattendedSideStep,
} from '../../shared/maestro-lib/refusal/unattended';
import type { TurnRefusal } from '../../shared/modelRefusal';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import type { SpawnResult, TurnSettlement } from './types';

/** What a spawn passes to have a refusal of it side-stepped. */
export interface RefusalSideStepRequest {
	provider: string;
	sideStep: UnattendedSideStep;
	/** Start `attempt` under the same process id. */
	respawn(attempt: SideStepAttempt): Promise<Pick<SpawnResult, 'success'>>;
}

/** The events that settle a turn for whoever waits on it. */
const ENDING_EVENTS = new Set(['data', 'agent-error', 'query-complete', 'model-refusal', 'exit']);

type HeldEvent = [event: string, ...args: unknown[]];

interface Hold {
	request: RefusalSideStepRequest;
	attempt: SideStepAttempt;
	/** Between a held exit and the next process. */
	between: boolean;
	cancelled: boolean;
	held: HeldEvent[];
	refusal?: TurnRefusal;
	providerSessionId?: string;
	/** The attempt ran a tool. */
	usedTools: boolean;
}

export class RefusalHolds {
	private readonly holds = new Map<string, Hold>();

	constructor(
		private readonly host: {
			emit(event: string, sessionId: string, ...args: unknown[]): void;
			kill(sessionId: string): void;
		}
	) {}

	open(sessionId: string, request: RefusalSideStepRequest): void {
		this.holds.set(sessionId, {
			request,
			attempt: request.sideStep.first,
			between: false,
			cancelled: false,
			held: [],
			usedTools: false,
		});
	}

	/** Forget a turn whose first process did not start. */
	close(sessionId: string): void {
		this.holds.delete(sessionId);
	}

	/** Offer an event before it is emitted. True when it was held, or belongs to a retry only. */
	take(event: string | symbol, sessionId: unknown, args: unknown[]): boolean {
		if (typeof event !== 'string' || typeof sessionId !== 'string') return false;
		const hold = this.holds.get(sessionId);
		if (!hold) return false;

		const { kind, target } = hold.attempt;
		if (event === 'turn-refused') {
			hold.refusal = args[1] as TurnRefusal;
			return false;
		}
		if (event === 'session-id') {
			hold.providerSessionId = args[0] as string;
			// A session of another provider is none of this agent's to resume.
			return !!target && target.provider !== hold.request.provider;
		}
		if (event === 'tool-execution') hold.usedTools = true;
		// The turn started once, whatever number of processes it takes.
		if (event === 'spawn') return hold.between || kind !== 'own';
		if (!ENDING_EVENTS.has(event)) return false;

		if (!hold.between) {
			const refused = hold.refusal !== undefined && !hold.refusal.recovered;
			// Nothing follows the last attempt, or an answer on the agent's own model.
			if (kind === 'own-fallback' || (kind === 'own' && !refused)) {
				if (event === 'exit') this.holds.delete(sessionId);
				return false;
			}
		}
		hold.held.push([event, ...args]);
		if (event === 'exit' && !hold.between) this.advance(sessionId, hold);
		return true;
	}

	/**
	 * Stop a turn that is between two processes, so there is none to signal. True when
	 * it was one; its exit then follows as an interrupted turn's.
	 */
	cancel(sessionId: string): boolean {
		const hold = this.holds.get(sessionId);
		if (!hold?.between) return false;
		hold.cancelled = true;
		return true;
	}

	cancelAll(): void {
		for (const sessionId of this.holds.keys()) this.cancel(sessionId);
	}

	private advance(sessionId: string, hold: Hold): void {
		hold.between = true;
		void this.runNext(sessionId, hold).catch((error: unknown) => {
			void captureException(error, { operation: 'refusalHold', sessionId });
			this.release(sessionId, hold, hold.held);
		});
	}

	/** Start what follows the attempt that just ended, or release its ending. */
	private async runNext(sessionId: string, hold: Hold): Promise<void> {
		const { sideStep, respawn } = hold.request;
		const ending = hold.held;
		let ended = describeEnding(hold);
		for (;;) {
			const attempt = await sideStep.next({ ...ended, stopped: ended.stopped || hold.cancelled });
			if (!attempt || hold.cancelled) return this.release(sessionId, hold, ending);

			hold.attempt = attempt;
			hold.held = [];
			hold.refusal = undefined;
			hold.providerSessionId = undefined;
			hold.usedTools = false;
			let started = false;
			try {
				started = (await respawn(attempt)).success;
			} catch (error) {
				logger.warn('Could not start the next attempt of a refused turn', 'Refusal', {
					sessionId,
					attempt: attempt.kind,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			if (started) return this.resume(sessionId, hold);
			ended = { succeeded: false, stopped: false };
		}
	}

	/** The next process runs. What it emitted while it was being started is still held. */
	private resume(sessionId: string, hold: Hold): void {
		const early = hold.held;
		const exited = early.some(([event]) => event === 'exit');
		hold.between = false;
		if (hold.attempt.kind === 'own-fallback') {
			this.holds.delete(sessionId);
			this.emitAll(sessionId, early);
		} else if (exited) {
			this.advance(sessionId, hold);
			return;
		}
		if (hold.cancelled && !exited) this.host.kill(sessionId);
	}

	private release(sessionId: string, hold: Hold, events: HeldEvent[]): void {
		if (this.holds.get(sessionId) === hold) this.holds.delete(sessionId);
		this.emitAll(sessionId, hold.cancelled ? events.flatMap(asInterrupted) : events);
	}

	private emitAll(sessionId: string, events: HeldEvent[]): void {
		for (const [event, ...args] of events) this.host.emit(event, sessionId, ...args);
	}
}

/** A stopped turn reports its exit and no failure. */
function asInterrupted([event, ...args]: HeldEvent): HeldEvent[] {
	if (event === 'agent-error' || event === 'model-refusal') return [];
	if (event !== 'exit') return [[event, ...args]];
	const [code, signal, settlement, ...rest] = args;
	return [
		[
			event,
			code,
			signal,
			{
				answerCaptured: false,
				...(settlement as TurnSettlement | undefined),
				outcome: 'interrupted',
			},
			...rest,
		],
	];
}

function describeEnding(hold: Hold): EndedAttempt {
	const exit = hold.held.find(([event]) => event === 'exit');
	const outcome = (exit?.[3] as TurnSettlement | undefined)?.outcome;
	return {
		refusal: hold.refusal,
		succeeded:
			exit?.[1] === 0 &&
			outcome !== 'crashed' &&
			!hold.held.some(([event]) => event === 'agent-error'),
		stopped: outcome === 'interrupted',
		sessionId: hold.providerSessionId,
		reply: hold.held
			.filter(([event]) => event === 'data')
			.map(([, text]) => String(text))
			.join(''),
		usedTools: hold.usedTools,
	};
}
