/**
 * Delegation summary: shared, process-agnostic pieces.
 *
 * One message can make an agent hand work to several others, and their results
 * come back as turns of their own. When the last one is in and the agent has
 * finished, one card at the end of the chat says which agents were involved and
 * what each got done.
 *
 * The facts on the card (who, how many hand-offs, how each ended, how long) are
 * read off the transcript. A model writes only the prose, so a wrong or missing
 * answer can never change them.
 *
 * Everything here is pure: the input a small model can hold, the reply contract,
 * and the stored record. The transcript is read by
 * `src/renderer/utils/delegationCascade.ts`, the model call is main-process only
 * (`src/main/delegation-summary/summarize.ts`).
 */

import type { DispatchCallbackStatus } from './dispatchCallbackCard';
import { formatDurationCompact } from './duration';
import { formatCountNoun, truncateAtWordBoundary } from './formatters';
import { clipMiddle, collapseWhitespace } from './stringUtils';
import type { ToolType } from './types';

/** The Local Models task that writes the summary. Assign it `off` to stop them. */
export const DELEGATION_SUMMARY_TASK_ID = 'delegation-summary';

/** The feature's name on the card and everywhere else. */
export const DELEGATION_SUMMARY_LABEL = 'Delegation summary';

/**
 * Hand-offs that must report back before a chat gets a summary. After a single
 * one, the agent's own closing reply already is the summary.
 */
export const DELEGATION_SUMMARY_MIN_HANDOFFS = 2;

// ---------------------------------------------------------------------------
// The stored card
// ---------------------------------------------------------------------------

/** One agent on the card. */
export interface DelegationSummaryAgent {
	sessionId: string;
	/** The last tab the work ran in. The jump arrow opens it. */
	tabId?: string;
	/** Display name at the time of the hand-off. */
	name: string;
	toolType: ToolType;
	/** Dispatches and asks this agent received. */
	handoffs: number;
	/** How its latest report ended. Absent when nothing reported back. */
	status?: DispatchCallbackStatus;
	/** What it got done, in the model's words. */
	outcome?: string;
}

/** What `LogEntry.delegationSummary` holds. Written once, never updated. */
export interface DelegationSummaryRecord {
	agents: DelegationSummaryAgent[];
	/** From the first hand-off to the end of the last turn. */
	durationMs: number;
	/** The overall result, in the model's words. */
	summary?: string;
	/** What still needs the user, in the model's words. */
	open?: string[];
	/** Why there is no prose, written for a person. */
	problem?: string;
}

/** `4 agents, 9 hand-offs, 1h 14m`. */
export function describeDelegationSummary(record: DelegationSummaryRecord): string {
	const handoffs = record.agents.reduce((total, agent) => total + agent.handoffs, 0);
	return [
		formatCountNoun(record.agents.length, 'agent'),
		formatCountNoun(handoffs, 'hand-off'),
		formatDurationCompact(record.durationMs),
	].join(', ');
}

/** The card as Markdown: what search, copy, and `maestro-cli session show` read. */
export function formatDelegationSummaryText(record: DelegationSummaryRecord): string {
	const agents = record.agents.map((agent) => {
		const status = agent.status && agent.status !== 'completed' ? ` (${agent.status})` : '';
		return `- **${agent.name}**${status}${agent.outcome ? `: ${agent.outcome}` : ''}`;
	});
	return [
		`**${DELEGATION_SUMMARY_LABEL}** (${describeDelegationSummary(record)})`,
		...(record.summary ? [record.summary] : []),
		...(record.problem ? [`No summary was written: ${record.problem}`] : []),
		agents.join('\n'),
		...(record.open?.length
			? [`Needs you:\n${record.open.map((item) => `- ${item}`).join('\n')}`]
			: []),
	].join('\n\n');
}

// ---------------------------------------------------------------------------
// What the model reads
// ---------------------------------------------------------------------------

/** One hand-off, as the model is shown it. */
export interface DelegationHandoff {
	task: string;
	status?: DispatchCallbackStatus;
	report?: string;
}

/** A finished cascade. `agents[i]` is keyed `A<i+1>` in the prompt and the reply. */
export interface DelegationSummaryInput {
	/** What people asked for, oldest first. */
	requests: string[];
	agents: { name: string; handoffs: DelegationHandoff[] }[];
	/** The delegating agent's closing reply. */
	reply?: string;
}

/** Context a local model needs for the capped input, the prompt, and the answer. */
export const DELEGATION_SUMMARY_CONTEXT_TOKENS = 8192;
/** A few sentences, and one line per agent. */
export const DELEGATION_SUMMARY_MAX_TOKENS = 1200;

// The parts share about 16,000 characters: 5,300 tokens at 3 characters each.
const REQUESTS_MAX_CHARS = 1500;
const REPLY_HEAD_CHARS = 1000;
const REPLY_TAIL_CHARS = 1500;
const HANDOFFS_MAX_CHARS = 12_000;
const TASK_MAX_CHARS = 300;
const REPORT_MAX_CHARS = 3000;

/**
 * Cut a cascade to what fits. Hand-offs share one allowance evenly, so many of
 * them each get less. A report keeps mostly its end, where an agent states its
 * result. The renderer calls it, so long reports never cross IPC.
 */
export function boundDelegationSummaryInput(input: DelegationSummaryInput): DelegationSummaryInput {
	const count = input.agents.reduce((total, agent) => total + agent.handoffs.length, 0);
	const share = Math.floor(HANDOFFS_MAX_CHARS / Math.max(1, count));
	const taskChars = Math.min(TASK_MAX_CHARS, Math.floor(share * 0.3));
	const reportChars = Math.min(REPORT_MAX_CHARS, share - taskChars);
	const reportHead = Math.floor(reportChars * 0.25);
	const requestChars = Math.floor(REQUESTS_MAX_CHARS / Math.max(1, input.requests.length));
	return {
		requests: input.requests.map((request) => clipMiddle(request, requestChars, 0)),
		agents: input.agents.map((agent) => ({
			name: agent.name,
			handoffs: agent.handoffs.map(({ task, status, report }) => ({
				task: clipMiddle(collapseWhitespace(task), taskChars, 0),
				...(status ? { status } : {}),
				...(report ? { report: clipMiddle(report, reportHead, reportChars - reportHead) } : {}),
			})),
		})),
		...(input.reply ? { reply: clipMiddle(input.reply, REPLY_HEAD_CHARS, REPLY_TAIL_CHARS) } : {}),
	};
}

/** The key agent `index` has in the prompt and in the reply. */
function agentKey(index: number): string {
	return `A${index + 1}`;
}

/** The model's input. Every part is data: the prompt file holds the instructions. */
export function formatDelegationSummaryInput(input: DelegationSummaryInput): string {
	const agents = input.agents.map((agent, index) => {
		const handoffs = agent.handoffs.map(
			({ task, status, report }) =>
				`<handoff status="${status ?? 'no report'}">\n<task>\n${task}\n</task>` +
				`${report ? `\n<report>\n${report}\n</report>` : ''}\n</handoff>`
		);
		return `<agent key="${agentKey(index)}" name=${JSON.stringify(agent.name)}>\n${handoffs.join('\n')}\n</agent>`;
	});
	return [
		...(input.requests.length > 0 ? [`<request>\n${input.requests.join('\n\n')}\n</request>`] : []),
		...agents,
		...(input.reply ? [`<final_reply>\n${input.reply}\n</final_reply>`] : []),
		// Last, so a model with no reply schema still answers for every agent.
		`Keys to answer in "agents": ${input.agents.map((_, index) => agentKey(index)).join(', ')}`,
	].join('\n\n');
}

// ---------------------------------------------------------------------------
// What the model answers
// ---------------------------------------------------------------------------

const SUMMARY_MAX_CHARS = 700;
const OUTCOME_MAX_CHARS = 300;
const OPEN_ITEM_MAX_CHARS = 240;
const OPEN_MAX_ITEMS = 5;

/** One key per agent, so a small model cannot skip one or mix two up. */
export function delegationSummaryReplySchema(agentCount: number): Record<string, unknown> {
	const keys = Array.from({ length: agentCount }, (_, index) => agentKey(index));
	return {
		type: 'object',
		properties: {
			agents: {
				type: 'object',
				properties: Object.fromEntries(
					keys.map((key) => [key, { type: 'string', maxLength: OUTCOME_MAX_CHARS }])
				),
				required: keys,
				additionalProperties: false,
			},
			summary: { type: 'string', maxLength: SUMMARY_MAX_CHARS },
			open: {
				type: 'array',
				items: { type: 'string', maxLength: OPEN_ITEM_MAX_CHARS },
				maxItems: OPEN_MAX_ITEMS,
			},
		},
		required: ['agents', 'summary', 'open'],
		additionalProperties: false,
	};
}

/** The model's prose. `outcomes[i]` belongs to `agents[i]` of the input. */
export interface DelegationSummaryProse {
	summary: string;
	outcomes: (string | undefined)[];
	open: string[];
}

function line(value: unknown, maxChars: number): string {
	return typeof value === 'string'
		? truncateAtWordBoundary(collapseWhitespace(value), maxChars)
		: '';
}

/** Read a model's answer, or `null` when it holds no summary. */
export function parseDelegationSummaryReply(
	value: unknown,
	agentCount: number
): DelegationSummaryProse | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	const { summary: rawSummary, agents, open } = value as Record<string, unknown>;
	const summary = line(rawSummary, SUMMARY_MAX_CHARS);
	if (!summary) return null;
	const byKey =
		typeof agents === 'object' && agents !== null ? (agents as Record<string, unknown>) : {};
	return {
		summary,
		outcomes: Array.from(
			{ length: agentCount },
			(_, index) => line(byKey[agentKey(index)], OUTCOME_MAX_CHARS) || undefined
		),
		open: (Array.isArray(open) ? open : [])
			.map((item) => line(item, OPEN_ITEM_MAX_CHARS))
			.filter(Boolean)
			.slice(0, OPEN_MAX_ITEMS),
	};
}

/** What main reports for one finished turn. */
export type DelegationSummaryResult =
	/** Work this tab handed over is still running: the cascade is not over. */
	| { status: 'waiting' }
	/** The task is Off. */
	| { status: 'off' }
	| ({ status: 'ok' } & DelegationSummaryProse)
	/** No model wrote it; the reason is written for a person. */
	| { status: 'unavailable'; reason: string };
