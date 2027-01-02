/**
 * Read a delegation cascade off a tab's transcript: the hand-offs one request
 * set off, the reports that came back, and the agent's closing reply.
 *
 * A cascade starts at the message that led to its first hand-off. A later
 * message from the user joins it while results are still out, or once it is
 * large enough to be summarized, and starts a new one otherwise. A summary card
 * closes everything above it.
 */

import {
	DELEGATION_SUMMARY_MIN_HANDOFFS,
	type DelegationHandoff,
	type DelegationSummaryAgent,
	type DelegationSummaryInput,
} from '../../shared/delegationSummary';
import {
	parseDispatchCallbackPrompt,
	type ParsedDispatchCallback,
} from '../../shared/dispatchCallbackCard';
import type { LogEntry } from '../types';
import { isAnswerEntry } from './logEntries';

export interface DelegationCascade {
	/** The last entry read. The card goes right after it. */
	lastEntryId: string;
	/** When the first hand-off was made. */
	startedAt: number;
	/** The agents involved, in the order they were first given work. */
	agents: DelegationSummaryAgent[];
	/** What the model reads. `input.agents` lines up with `agents`. */
	input: DelegationSummaryInput;
}

interface OpenHandoff {
	tabId?: string;
	agent: DelegationSummaryAgent;
	handoff: DelegationHandoff;
}

/** A dispatch result Maestro delivered as a turn, or `null` for any other entry. */
export function dispatchCallbackOf(entry: LogEntry): ParsedDispatchCallback | null {
	return entry.source === 'user' ? parseDispatchCallbackPrompt(entry.text ?? '') : null;
}

/** The unsummarized cascade at the end of `logs`, or `null` when there is none. */
export function collectDelegationCascade(logs: readonly LogEntry[]): DelegationCascade | null {
	let agents = new Map<string, { agent: DelegationSummaryAgent; handoffs: DelegationHandoff[] }>();
	let awaited: OpenHandoff[] = [];
	let reportingHandoffs = 0;
	let requests: string[] = [];
	let startedAt = 0;
	let reply: string | undefined;

	const reset = (): void => {
		agents = new Map();
		awaited = [];
		reportingHandoffs = 0;
		requests = [];
	};

	for (const entry of logs) {
		if (entry.delegationSummary) {
			reset();
			continue;
		}

		const { delegation } = entry;
		if (delegation) {
			if (agents.size === 0) startedAt = entry.timestamp;
			let known = agents.get(delegation.toSessionId);
			if (!known) {
				known = {
					agent: {
						sessionId: delegation.toSessionId,
						name: delegation.toAgentName,
						toolType: delegation.toToolType,
						handoffs: 0,
					},
					handoffs: [],
				};
				agents.set(delegation.toSessionId, known);
			}
			const handoff: DelegationHandoff = { task: delegation.subject };
			known.agent.handoffs++;
			known.handoffs.push(handoff);
			if (delegation.toTabId) known.agent.tabId = delegation.toTabId;
			if (delegation.reportsBack) {
				reportingHandoffs++;
				awaited.push({ tabId: delegation.toTabId, agent: known.agent, handoff });
			}
			continue;
		}

		if (entry.source === 'user') {
			reply = undefined;
			const callback = dispatchCallbackOf(entry);
			if (callback) {
				const index = awaited.findIndex(
					({ tabId, agent }) =>
						agent.sessionId === callback.targetAgentId && (!tabId || tabId === callback.tabId)
				);
				if (index === -1) continue;
				const [{ agent, handoff }] = awaited.splice(index, 1);
				agent.status = callback.status;
				agent.tabId = callback.tabId;
				handoff.status = callback.status;
				if (callback.dispatchedPrompt) handoff.task = callback.dispatchedPrompt;
				if (callback.output) handoff.report = callback.output;
				continue;
			}
			// Auto Drive's own nudge and a steer both belong to the work under way.
			if (entry.autoDrive || entry.steered) continue;
			if (awaited.length === 0 && reportingHandoffs < DELEGATION_SUMMARY_MIN_HANDOFFS) reset();
			if (entry.text?.trim()) requests.push(entry.text);
			continue;
		}

		if (isAnswerEntry(entry)) reply = entry.text;
	}

	if (reportingHandoffs < DELEGATION_SUMMARY_MIN_HANDOFFS) return null;
	const involved = [...agents.values()];
	return {
		lastEntryId: logs[logs.length - 1].id,
		startedAt,
		agents: involved.map(({ agent }) => agent),
		input: {
			requests,
			agents: involved.map(({ agent, handoffs }) => ({ name: agent.name, handoffs })),
			...(reply ? { reply } : {}),
		},
	};
}
