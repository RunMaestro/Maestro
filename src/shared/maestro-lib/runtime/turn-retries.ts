/**
 * Agent Resilience on a host with no desktop: a turn that failed on a provider wall is sent again
 * by the host, on the desktop's own rules (`src/shared/retryClassification.ts`: which errors, the
 * agent's two switches, the schedule).
 *
 * This holds the retries and their timers, one per tab. The queue holds the message
 * (`ExecutionQueueOptions.retryScope`), and `turns.ts` writes the card and joins the two.
 */

import type { AgentError } from '../../types';
import {
	nextRetryAt,
	retryHoldScopeFor,
	retryStrategyFor,
	tokenExhaustionResetAt,
	type ResilienceSwitches,
	type RetryHoldScope,
} from '../../retryClassification';
import type { TurnRetry } from './waiting-turns-store';

/** Node fires a longer timer at once; the wait is cut here and looked at again. */
const MAX_TIMER_MS = 2 ** 31 - 1;

interface HeldRetry {
	retry: TurnRetry;
	/** Its time came: the message may start as soon as the queue lets it. */
	due: boolean;
	/** The provider choice that failed (`providerSignature`): another one is tried at once. */
	signature: string;
	cancel?: () => void;
}

export interface TurnRetries {
	/** Take a failed turn over: schedule its resend, or undefined when no retry takes the error. */
	take(
		agentId: string,
		failed: {
			tabId: string;
			itemId: string;
			error: AgentError;
			/** The attempt ran a tool before it failed, so that outage was over: this is a new one. */
			progressed: boolean;
		}
	): TurnRetry | undefined;
	/** Take up a retry the last host left. One whose time passed goes at once. */
	restore(agentId: string, retry: TurnRetry): void;
	of(agentId: string, tabId: string): TurnRetry | undefined;
	/** The tabs of an agent with a retry. */
	tabs(agentId: string): ReadonlySet<string>;
	/** How far a retry holds this tab now (`ExecutionQueueOptions.retryScope`). */
	scope(agentId: string, tabId: string): RetryHoldScope | undefined;
	/** The agent changed: a retry waiting on another provider, model, or binary goes now. */
	agentChanged(agentId: string): void;
	/** Drop a tab's retry, or all of an agent's. Answers the ones dropped. */
	end(agentId: string, tabId?: string): TurnRetry[];
	dispose(): void;
}

export function createTurnRetries(options: {
	now(): number;
	newId(): string;
	schedule(run: () => void, ms: number): () => void;
	agent(agentId: string): (ResilienceSwitches & Record<string, unknown>) | undefined;
	/** Does this item's turn run or start now? */
	isRunning(agentId: string, retry: TurnRetry): boolean;
	/** A retry's time came: look at the agent's queue. */
	onDue(agentId: string): void;
}): TurnRetries {
	const agents = new Map<string, Map<string, HeldRetry>>();

	/** What decides which provider answers, as the desktop's retry watches it. */
	function providerSignature(agentId: string): string {
		const agent = options.agent(agentId);
		return JSON.stringify(
			[
				'toolType',
				'customModel',
				'customEffort',
				'enableMaestroP',
				'maestroPMode',
				'customPath',
			].map((key) => agent?.[key] ?? null)
		);
	}

	function fire(agentId: string, held: HeldRetry): void {
		held.cancel?.();
		held.cancel = undefined;
		held.due = true;
		options.onDue(agentId);
	}

	function arm(agentId: string, held: HeldRetry): void {
		const wait = Math.max(0, held.retry.nextRetryAt - options.now());
		held.cancel = options.schedule(
			() => (wait > MAX_TIMER_MS ? arm(agentId, held) : fire(agentId, held)),
			Math.min(wait, MAX_TIMER_MS)
		);
	}

	function hold(agentId: string, retry: TurnRetry): void {
		const tabs = agents.get(agentId) ?? new Map<string, HeldRetry>();
		agents.set(agentId, tabs);
		tabs.get(retry.tabId)?.cancel?.();
		const held: HeldRetry = { retry, due: false, signature: providerSignature(agentId) };
		tabs.set(retry.tabId, held);
		arm(agentId, held);
	}

	/** A due retry lets its message start, and holds the rest again while that turn runs. */
	const holds = (agentId: string, held: HeldRetry): boolean =>
		!held.due || options.isRunning(agentId, held.retry);

	return {
		take(agentId, { tabId, itemId, error, progressed }) {
			const strategy = retryStrategyFor(error, options.agent(agentId) ?? {});
			if (!strategy) return undefined;
			const prior = agents.get(agentId)?.get(tabId)?.retry;
			const outage = prior?.itemId === itemId && !progressed ? prior : undefined;
			const now = options.now();
			const attempt = outage ? outage.attempt + 1 : 0;
			const retry: TurnRetry = {
				tabId,
				itemId,
				outageId: outage?.outageId ?? options.newId(),
				strategy,
				scope: retryHoldScopeFor(error),
				attempt,
				startedAt: outage?.startedAt ?? now,
				nextRetryAt: nextRetryAt(strategy, error, attempt, now),
			};
			hold(agentId, retry);
			return retry;
		},
		restore: hold,
		of: (agentId, tabId) => agents.get(agentId)?.get(tabId)?.retry,
		tabs: (agentId) => new Set(agents.get(agentId)?.keys()),
		scope(agentId, tabId) {
			const tabs = agents.get(agentId);
			if (!tabs) return undefined;
			for (const held of tabs.values()) {
				if (held.retry.scope === 'agent' && holds(agentId, held)) return 'agent';
			}
			const own = tabs.get(tabId);
			return own && holds(agentId, own) ? 'tab' : undefined;
		},
		agentChanged(agentId) {
			const tabs = agents.get(agentId);
			if (!tabs?.size) return;
			const signature = providerSignature(agentId);
			for (const held of [...tabs.values()]) {
				if (held.due || held.signature === signature) continue;
				held.signature = signature;
				fire(agentId, held);
			}
		},
		end(agentId, tabId) {
			const tabs = agents.get(agentId);
			const ended = [...(tabs?.values() ?? [])].filter(
				(held) => tabId === undefined || held.retry.tabId === tabId
			);
			for (const held of ended) {
				held.cancel?.();
				tabs?.delete(held.retry.tabId);
			}
			if (tabs?.size === 0) agents.delete(agentId);
			return ended.map((held) => held.retry);
		},
		dispose() {
			for (const tabs of agents.values()) for (const held of tabs.values()) held.cancel?.();
			agents.clear();
		},
	};
}

/** `Dec 23, 2:05 PM CST`: the card is read on another machine, so the time names its zone. */
function clock(at: number): string {
	return new Date(at).toLocaleString('en-US', {
		month: 'short',
		day: 'numeric',
		hour: 'numeric',
		minute: '2-digit',
		timeZoneName: 'short',
	});
}

const resends = (count: number): string => `${count} ${count === 1 ? 'retry' : 'retries'}`;

/** The card's words while the host waits: the error, when it sends again, and a named reset. */
export function retryWaitingText(retry: TurnRetry, error: AgentError, now: number): string {
	const resetAt =
		retry.strategy === 'token-exhaustion' ? tokenExhaustionResetAt(error, now) : undefined;
	const reset =
		resetAt !== undefined && resetAt > now ? ` The limit resets ${clock(resetAt)}.` : '';
	const tried = retry.attempt > 0 ? ` after ${resends(retry.attempt)}` : '';
	return `${error.message}\nThe host sends this message again ${clock(retry.nextRetryAt)}${tried}.${reset}`;
}

/** The card's words once the retry is over. `attempt` counts reschedules, so a resend that ran is one more. */
export function retryEndedText(
	retry: TurnRetry,
	how: 'recovered' | 'failed' | 'interrupted' | 'held' | 'removed'
): string {
	switch (how) {
		case 'recovered':
			return `The host sent this message again after a provider error: ${resends(retry.attempt + 1)}.`;
		case 'failed':
			return 'Auto-retry ended on the host. The resend failed with a different error.';
		case 'interrupted':
			return `Auto-retry stopped on the host after ${resends(retry.attempt + 1)}.`;
		case 'held':
			return `Auto-retry stopped on the host after ${resends(retry.attempt)}. The message is held in the queue.`;
		case 'removed':
			return `Auto-retry stopped on the host after ${resends(retry.attempt)}.`;
	}
}
