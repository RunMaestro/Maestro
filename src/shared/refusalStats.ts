/**
 * What a set of refused turns adds up to. The Usage Dashboard's Refusals tab and
 * `maestro-cli stats-refusals` both read this one summary, so they agree.
 *
 * The two reasons are never added together: a provider that declines a request
 * and a tool call nobody could approve have different causes and different cures.
 */

import { fillDaySeries } from './daySeries';
import { firstWholeLocalDay, parseLocalYmd, toLocalYmd } from './localDay';
import { normalizeModelId } from './modelPricing';
import { usageReadWindow, type UsageReadWindow } from './statsTimeRange';
import type {
	RefusalEvent,
	RefusalOutcome,
	RefusalReason,
	RefusalSurface,
	StatsTimeRange,
} from './stats-types';

export const REFUSAL_REASONS: readonly RefusalReason[] = ['model-declined', 'permission-refused'];

export const REFUSAL_REASON_LABELS: Record<RefusalReason, string> = {
	'model-declined': 'Model declined',
	'permission-refused': 'Permission refused',
};

/** Best result first, the order every surface lists and stacks them in. */
export const REFUSAL_OUTCOMES: readonly RefusalOutcome[] = [
	'recovered',
	'side-stepped',
	'side-step-failed',
	'standing',
];

export const REFUSAL_OUTCOME_LABELS: Record<RefusalOutcome, string> = {
	recovered: 'Recovered by the provider',
	'side-stepped': 'Side-stepped',
	'side-step-failed': 'Side-step failed',
	standing: 'Left standing',
};

export const REFUSAL_SURFACE_LABELS: Record<RefusalSurface, string> = {
	chat: 'Chat',
	'auto-run': 'Auto Run',
	cue: 'Cue',
	'group-chat': 'Group Chat',
	consult: 'Consult',
	background: "Maestro's own work",
	unknown: 'Unknown',
};

/**
 * The surfaces whose turns are counted somewhere, so a rate can include them.
 * Group chat, consult and background turns are not, and a refusal there would
 * have no turn to divide by.
 */
const COUNTED_SURFACES: ReadonlySet<RefusalSurface> = new Set(['chat', 'auto-run', 'cue']);

/** Turns one agent ran on one local day, on the surfaces a rate covers. */
export interface AgentTurnDay {
	/** Local `YYYY-MM-DD`. */
	date: string;
	/** Maestro agent id. */
	sessionId: string;
	count: number;
}

/** Refused turns over all turns, on the surfaces whose turns are counted. */
export interface RefusalRate {
	refused: number;
	turns: number;
	/** 0-100, or null when no turn was counted. */
	percent: number | null;
}

export type RefusalOutcomeCounts = Record<RefusalOutcome, number>;

export interface RefusalGroup {
	/** Model, category, agent id or surface; '' when the refusal did not say. */
	key: string;
	count: number;
	/** The part of `count` that still got an answer: recovered or side-stepped. */
	answered: number;
}

export interface RefusalAgentGroup extends RefusalGroup {
	/** The agent's name, or null when it no longer exists. */
	name: string | null;
	rate: RefusalRate;
}

export interface RefusalDay {
	date: string;
	outcomes: RefusalOutcomeCounts;
	rate: RefusalRate;
}

export interface RefusalReasonStats {
	count: number;
	outcomes: RefusalOutcomeCounts;
	rate: RefusalRate;
	/** Gap-filled over the window. */
	byDay: RefusalDay[];
	byModel: RefusalGroup[];
	byCategory: RefusalGroup[];
	byAgent: RefusalAgentGroup[];
	bySurface: RefusalGroup[];
}

export interface RefusalStats {
	range: StatsTimeRange;
	window: UsageReadWindow;
	/**
	 * The first whole local day refusals were recorded as they happened, when the
	 * window starts before it; else null. Rates count nothing from before it, so an
	 * imported refusal is only ever a count.
	 */
	rateSince: string | null;
	reasons: Record<RefusalReason, RefusalReasonStats>;
}

export interface RefusalStatsInput {
	range: StatsTimeRange;
	events: readonly RefusalEvent[];
	/** Turns from `since` on. */
	turns: readonly AgentTurnDay[];
	/** Epoch ms refusals are on record from, as they happen. */
	since: number;
	agentName: (sessionId: string) => string | null;
	now?: number;
}

/**
 * Epoch ms the rate counts from: the first whole day of the record. The day recording
 * began has turns from before it, whose refusals nobody wrote down.
 */
export function rateStart(since: number): number {
	return parseLocalYmd(firstWholeLocalDay(since))?.getTime() ?? since;
}

/** The name of a refusal's agent. An empty id is a refusal no agent could be found for. */
export function refusalAgentLabel(agent: Pick<RefusalAgentGroup, 'key' | 'name'>): string {
	return agent.name ?? (agent.key ? 'Deleted agent' : 'Agent not known');
}

export function emptyRefusalOutcomes(): RefusalOutcomeCounts {
	return { recovered: 0, 'side-stepped': 0, 'side-step-failed': 0, standing: 0 };
}

/** Refused turns that still got an answer. */
export function answeredRefusals(outcomes: RefusalOutcomeCounts): number {
	return outcomes.recovered + outcomes['side-stepped'];
}

function rateOf(refused: number, turns: number): RefusalRate {
	return {
		refused,
		turns,
		// A turn that is refused before the provider answers can miss the turn count.
		percent: turns > 0 ? Math.min(100, (refused / turns) * 100) : null,
	};
}

function sum(rows: readonly AgentTurnDay[]): number {
	return rows.reduce((total, row) => total + row.count, 0);
}

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const row of rows) {
		const key = keyOf(row);
		const group = groups.get(key);
		if (group) group.push(row);
		else groups.set(key, [row]);
	}
	return groups;
}

function countOutcomes(events: readonly RefusalEvent[]): RefusalOutcomeCounts {
	const outcomes = emptyRefusalOutcomes();
	for (const event of events) outcomes[event.outcome]++;
	return outcomes;
}

function rankGroups(
	events: readonly RefusalEvent[],
	keyOf: (event: RefusalEvent) => string
): RefusalGroup[] {
	return Array.from(groupBy(events, keyOf), ([key, group]) => ({
		key,
		count: group.length,
		answered: answeredRefusals(countOutcomes(group)),
	})).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

function summarizeReason(
	events: readonly RefusalEvent[],
	window: UsageReadWindow,
	{ turns, since, agentName }: RefusalStatsInput
): RefusalReasonStats {
	const rateFrom = rateStart(since);
	const inRate = (event: RefusalEvent) =>
		event.turnStartedAt >= rateFrom && COUNTED_SURFACES.has(event.surface);
	const rate = (refused: readonly RefusalEvent[], ran: readonly AgentTurnDay[]) =>
		rateOf(refused.filter(inRate).length, sum(ran));

	const turnsByDay = groupBy(turns, (row) => row.date);
	const turnsByAgent = groupBy(turns, (row) => row.sessionId);
	const eventsByDay = groupBy(events, (event) => toLocalYmd(event.turnStartedAt));
	const eventsByAgent = groupBy(events, (event) => event.sessionId);
	const dayOf = (date: string): RefusalDay => {
		const refused = eventsByDay.get(date) ?? [];
		return {
			date,
			outcomes: countOutcomes(refused),
			rate: rate(refused, turnsByDay.get(date) ?? []),
		};
	};

	return {
		count: events.length,
		outcomes: countOutcomes(events),
		rate: rate(events, turns),
		byDay: fillDaySeries([], window.startYmd, window.endYmd, dayOf),
		// Claude reports one model with and without its context-window marker.
		byModel: rankGroups(events, (event) => normalizeModelId(event.model ?? '')),
		byCategory: rankGroups(events, (event) => event.category ?? ''),
		byAgent: rankGroups(events, (event) => event.sessionId).map((group) => ({
			...group,
			name: agentName(group.key),
			rate: rate(eventsByAgent.get(group.key) ?? [], turnsByAgent.get(group.key) ?? []),
		})),
		bySurface: rankGroups(events, (event) => event.surface),
	};
}

export function summarizeRefusals(input: RefusalStatsInput): RefusalStats {
	const now = input.now ?? Date.now();
	const rateSince = firstWholeLocalDay(input.since);
	const first = input.events.reduce(
		(oldest, event) => Math.min(oldest, event.turnStartedAt),
		Math.min(input.since, now)
	);
	const window = usageReadWindow(input.range, toLocalYmd(first), now);
	const ofReason = (reason: RefusalReason) =>
		summarizeReason(
			input.events.filter((event) => event.reason === reason),
			window,
			input
		);
	return {
		range: input.range,
		window,
		rateSince: rateSince > window.startYmd ? rateSince : null,
		reasons: {
			'model-declined': ofReason('model-declined'),
			'permission-refused': ofReason('permission-refused'),
		},
	};
}

/** `0.4%`, `12%`; a rate too small to show reads `<0.1%`, never zero. */
export function formatRefusalRate(rate: RefusalRate): string | null {
	if (rate.percent === null) return null;
	if (rate.percent > 0 && rate.percent < 0.1) return '<0.1%';
	return `${rate.percent >= 10 ? Math.round(rate.percent) : Number(rate.percent.toFixed(1))}%`;
}
