/**
 * Flows: every Cue pipeline read from its trigger down. `maestro-cli cue
 * fleet` prints this, and Needs Attention takes its unreachable steps from it.
 *
 * One flow per ROOT: an enabled or switched-off subscription whose event is
 * not `agent.completed`, or an agent outside Cue whose own finished turns start
 * a chain. Under the root, every `agent.completed` follower is a child of the
 * step it waits on, depth first. The edges are the DECLARED edges
 * `buildCueFleetChains` matched the way the engine does, so this module never
 * re-derives which completion starts which subscription.
 *
 * - Fan-out: siblings under one step.
 * - Fan-in and diamonds: a step appears once per flow, under the first source
 *   the walk reaches; its other sources are listed on it (`alsoAfter`).
 * - Loops: an edge back to a step already on the path is not followed; the
 *   step it leaves from names the step it returns to (`loopsBackTo`).
 * - A switched-off step is shown but never expanded: nothing after it runs.
 *   Its followers, unless another flow reaches them, land in the last group,
 *   "No trigger reaches it", with the reason. So does a follower whose source
 *   names no agent or no subscription that exists.
 *
 * Nothing is dropped: every subscription is a step in at least one flow, so
 * every pipeline has a row.
 *
 * Status comes from the inputs the rest of the summary already reads: the
 * newest run per agent and subscription and the engine's failure streaks.
 * Needs Attention then reads these rows (their failed steps through the same
 * streaks, their orphan rows directly), and {@link applyCueAttentionToFlows}
 * hands its verdict back as `needsAttention`. Nothing is worked out twice, so
 * the two cannot disagree.
 */

import type { CueEventType, CueRunStatus } from './contracts';
import type { CueFailureStreak } from './failure-streak';
import type { CueAttentionGroup, CueAttentionKind } from './fleet-attention';
import type { CueFleetChains } from './fleet-chains';
import { formatDurationCompact } from '../duration';
import { parseSubscriptionName } from './cue-summary';
import { describeFireAt, describeIntervalMinutes, describeScheduleDays } from './scheduled-tasks';
import {
	cueRunKey,
	lastRunOf,
	resolveAgentIds,
	type CueFleetAgent,
	type CueFleetSubscription,
} from './fleet-summary';

// ============================================================================
// Types
// ============================================================================

export type CueFlowGroupKind =
	| 'schedule'
	| 'heartbeat'
	| 'once'
	| 'file'
	| 'github'
	| 'task'
	| 'webhook'
	| 'presence'
	| 'power'
	| 'wake'
	| 'idle'
	| 'startup'
	| 'cli'
	| 'plugin'
	| 'autorun'
	| 'agent'
	| 'orphan';

/** Order the groups are listed in. "No trigger reaches it" is always last. */
export const CUE_FLOW_GROUP_ORDER: readonly CueFlowGroupKind[] = [
	'schedule',
	'heartbeat',
	'once',
	'file',
	'github',
	'task',
	'webhook',
	'presence',
	'power',
	'wake',
	'idle',
	'startup',
	'cli',
	'plugin',
	'autorun',
	'agent',
	'orphan',
];

export const CUE_FLOW_GROUP_LABELS: Record<CueFlowGroupKind, string> = {
	schedule: 'On a schedule',
	heartbeat: 'Every few minutes',
	once: 'Once',
	file: 'When a file changes',
	github: 'GitHub',
	task: 'When a task is pending',
	webhook: 'When a webhook is called',
	presence: 'When you leave or come back',
	power: 'When the power source changes',
	wake: 'When the computer wakes',
	idle: 'When an agent goes idle',
	startup: 'At app start',
	cli: 'From the CLI',
	plugin: 'When a plugin reports an event',
	autorun: 'When an Auto Run finishes',
	agent: 'When an agent finishes a turn',
	orphan: 'No trigger reaches it',
};

const GROUP_OF_EVENT: Record<Exclude<CueEventType, 'agent.completed'>, CueFlowGroupKind> = {
	'time.scheduled': 'schedule',
	'time.heartbeat': 'heartbeat',
	'time.once': 'once',
	'file.changed': 'file',
	'github.pull_request': 'github',
	'github.issue': 'github',
	'github.label': 'github',
	'task.pending': 'task',
	'webhook.received': 'webhook',
	'presence.return': 'presence',
	'presence.leave': 'presence',
	'power.battery': 'power',
	'power.ac': 'power',
	'system.wake': 'wake',
	'agent.idle': 'idle',
	'app.startup': 'startup',
	'cli.trigger': 'cli',
	'plugin.event': 'plugin',
	'autorun.completed': 'autorun',
};

/**
 * - ok: the newest run completed.
 * - failed: the newest run failed (an open failure streak, the same one Needs
 *   Attention lists).
 * - running: the newest run has started and not ended.
 * - stopped: the newest run ended without completing and is not part of a
 *   failure streak (stopped by hand, or cut short when the app quit).
 * - not-reached: the newest pass of the flow has not got here: a step above
 *   ran after this step's newest run.
 * - never: no run in the history the database keeps.
 * - unknown: run history could not be read, or a run carries no status.
 */
export type CueFlowStepStatus =
	| 'ok'
	| 'failed'
	| 'running'
	| 'stopped'
	| 'not-reached'
	| 'never'
	| 'unknown';

export interface CueFlowStep {
	/** The subscription's fleet key. */
	key: string;
	/** 1-based position in its flow, depth first. */
	number: number;
	subscriptionName: string;
	pipelineName: string;
	/**
	 * What to call the step: its `label` or name, or `step N` when the name was
	 * generated by the pipeline editor (`<pipeline>-chain-N`, `-fanin`).
	 */
	label: string;
	/** First line of the prompt (or command) when the name says nothing about the step. */
	detail?: string;
	agentIds: string[];
	agentNames: string[];
	enabled: boolean;
	status: CueFlowStepStatus;
	lastRunMs?: number;
	/** Consecutive failed runs; 0 unless `status` is `failed`. */
	consecutiveFailures: number;
	/** Runs on a different agent than the step above it. */
	handsOff: boolean;
	/** Labels of the steps above it on the path that this step starts again. */
	loopsBackTo: string[];
	/** Its other sources: steps outside this branch it also runs after. */
	alsoAfter: string[];
	/** True when it waits for EVERY source (several source agents), not any one. */
	fanIn: boolean;
	children: CueFlowStep[];
}

export interface CueFlow {
	id: string;
	kind: CueFlowGroupKind;
	/** The root subscription's event. Unset on `agent` and `orphan` flows. */
	event?: CueEventType;
	/** The trigger in plain words: `Daily 06:30`, `Every 5m`, `docs/**`, `At app start`. */
	trigger: string;
	/** A second line: the watched path, a GitHub repo, or why nothing reaches an orphan. */
	triggerDetail?: string;
	/** Engine's next fire, for time triggers that are on. */
	nextFireMs?: number;
	/** Newest run of the first step. For event triggers, the last time the event came. */
	lastRunMs?: number;
	/** Top-level steps. One, except an agent's turns feeding several followers. */
	steps: CueFlowStep[];
	stepCount: number;
	/**
	 * Number of the first step whose newest run failed, depth first. Where it
	 * failed, not where the flow stopped: a child with no status filter still
	 * runs after a failed step.
	 */
	failedAtStep?: number;
	/** The root is switched off: nothing in the flow runs. */
	enabled: boolean;
	pipelineNames: string[];
	agentIds: string[];
	/**
	 * A step is in a Needs Attention group that is not muted. False until
	 * {@link applyCueAttentionToFlows} runs.
	 */
	needsAttention: boolean;
	hasLoop: boolean;
}

export interface CueFleetFlows {
	/** Sorted by {@link CUE_FLOW_GROUP_ORDER}, chains first inside each group. */
	flows: CueFlow[];
	/** Distinct pipeline names across every subscription. */
	totalPipelines: number;
	/** Pipelines with a step in a flow of more than one step. */
	chainPipelines: number;
}

export interface CueFlowsInput {
	nowMs: number;
	fleetSubs: readonly CueFleetSubscription[];
	agents: readonly CueFleetAgent[];
	/** The summary's chains: their declared edges are the flow edges. */
	chains: CueFleetChains;
	/** Newest run per `cueRunKey(sessionId, subscriptionName)`. */
	lastRuns: ReadonlyMap<string, number>;
	/** Status of that newest run, by the same key. A step is `ok` only on `completed`. */
	lastStatuses: ReadonlyMap<string, CueRunStatus>;
	/**
	 * False when run history could not be read: a step with no run is then
	 * `unknown`, not `never`. Defaults to true.
	 */
	historyAvailable?: boolean;
	/**
	 * Every open failure streak, at its alert threshold or not: the same list
	 * Needs Attention reads, so each red step is one of its items.
	 */
	streaks: readonly CueFailureStreak[];
	/** The engine's next fire for a subscription, when it has one. */
	nextFireAt?: (fleetSub: CueFleetSubscription) => number | undefined;
}

// ============================================================================
// Words
// ============================================================================

function asList(value: string | string[] | undefined): string[] {
	if (value === undefined) return [];
	return Array.isArray(value) ? value : [value];
}

/** The trigger of a root subscription in plain words, plus an optional second line. */
export function describeCueFlowTrigger(fleetSub: CueFleetSubscription): {
	trigger: string;
	detail?: string;
} {
	const { sub } = fleetSub;
	switch (sub.event) {
		case 'time.scheduled': {
			const days = describeScheduleDays(sub.schedule_days);
			const times = (sub.schedule_times ?? []).join(', ') || 'no time set';
			return { trigger: `${days === 'Every day' ? 'Daily' : days} ${times}` };
		}
		case 'time.heartbeat':
			return { trigger: `Every ${describeIntervalMinutes(sub.interval_minutes ?? 0)}` };
		case 'time.once':
			return {
				trigger: sub.fire_at ? `Once, ${describeFireAt(sub.fire_at)}` : 'Once, no time set',
			};
		case 'file.changed':
			return { trigger: sub.watch || 'Any file', detail: 'file changes' };
		case 'task.pending':
			return { trigger: sub.watch || 'Any markdown file', detail: 'unchecked task' };
		case 'github.pull_request':
			return { trigger: 'New pull request', detail: sub.repo || 'this repo' };
		case 'github.issue':
			return { trigger: 'New issue', detail: sub.repo || 'this repo' };
		case 'github.label': {
			const labels = sub.gh_labels?.length ? sub.gh_labels.join(', ') : 'any label';
			return { trigger: `Label added: ${labels}`, detail: sub.repo || 'this repo' };
		}
		case 'webhook.received':
			return { trigger: 'Webhook call' };
		case 'presence.return':
			return {
				trigger: 'You come back',
				...(sub.away_minutes ? { detail: `after ${sub.away_minutes}m away` } : {}),
			};
		case 'presence.leave':
			return {
				trigger: 'You step away',
				...(sub.away_minutes ? { detail: `for ${sub.away_minutes}m` } : {}),
			};
		case 'power.battery':
			return { trigger: 'Switched to battery' };
		case 'power.ac':
			return { trigger: 'Plugged in' };
		case 'system.wake':
			return {
				trigger: 'Computer wakes',
				...(sub.min_sleep_minutes ? { detail: `after ${sub.min_sleep_minutes}m asleep` } : {}),
			};
		case 'agent.idle':
			return {
				trigger: 'Agent goes idle',
				...(sub.idle_minutes ? { detail: `for ${sub.idle_minutes}m` } : {}),
			};
		case 'app.startup':
			return { trigger: 'At app start' };
		case 'cli.trigger':
			return { trigger: 'From CLI' };
		case 'plugin.event':
			return { trigger: 'Plugin event' };
		case 'autorun.completed':
			return { trigger: 'An Auto Run finishes' };
		case 'agent.completed':
			return { trigger: 'When another step finishes' };
	}
}

/** Past this, a next fire reads as a day, not a count of hours. */
const NEXT_FIRE_AS_DATE_MS = 24 * 3_600_000;

/** `next in 5h 22m`, or for a fire more than a day out `next Sun, Dec 27`. */
export function describeNextFire(nextFireMs: number, nowMs: number): string {
	const wait = Math.max(0, nextFireMs - nowMs);
	if (wait < NEXT_FIRE_AS_DATE_MS) return `next in ${formatDurationCompact(wait)}`;
	return `next ${new Date(nextFireMs).toLocaleDateString(undefined, {
		weekday: 'short',
		month: 'short',
		day: 'numeric',
	})}`;
}

/** Most characters of a prompt line carried in the summary; the UI ellipsizes further. */
const DETAIL_MAX_CHARS = 160;

function firstLineOf(fleetSub: CueFleetSubscription): string | undefined {
	const { sub } = fleetSub;
	let text: string | undefined;
	if (sub.action === 'command' && sub.command) {
		text =
			sub.command.mode === 'shell'
				? `$ ${sub.command.shell}`
				: `send to ${sub.command.cli.target}: ${sub.command.cli.message ?? 'the output above'}`;
	} else {
		text = sub.prompt;
	}
	const line = text
		?.split('\n')
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	if (!line) return undefined;
	return line.length > DETAIL_MAX_CHARS ? `${line.slice(0, DETAIL_MAX_CHARS - 3)}...` : line;
}

/** What other places call a subscription: its `label`, else its name. */
function refName(fleetSub: CueFleetSubscription): string {
	return fleetSub.sub.label?.trim() || fleetSub.sub.name;
}

/**
 * A step's label. A name the pipeline editor generated (`<pipeline>-chain-N`,
 * `<pipeline>-fanin`) says nothing about the step, so it reads `step N`; the
 * first step, named after its pipeline, keeps that name. Either way the first
 * line of the prompt rides along as the detail.
 */
function stepLabel(
	fleetSub: CueFleetSubscription,
	number: number
): { label: string; detail?: string } {
	const userLabel = fleetSub.sub.label?.trim();
	if (userLabel) return { label: userLabel };
	const parsed = parseSubscriptionName(fleetSub.sub.name);
	if (parsed.base !== fleetSub.pipelineName) return { label: fleetSub.sub.name };
	const generated = parsed.chainIndex !== undefined || parsed.fanin;
	return {
		label: generated ? `step ${number}` : fleetSub.sub.name,
		detail: firstLineOf(fleetSub),
	};
}

// ============================================================================
// Builder
// ============================================================================

function sameAgents(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((id) => b.includes(id));
}

/** Status of the run `lastRunOf()` picks: the newest across the owner and its targets. */
function newestRunStatus(
	fs: CueFleetSubscription,
	lastRuns: ReadonlyMap<string, number>,
	lastStatuses: ReadonlyMap<string, CueRunStatus>
): CueRunStatus | undefined {
	let newest: { at: number; status?: CueRunStatus } | undefined;
	for (const id of new Set([...fs.runsOn, fs.ownerId])) {
		const key = cueRunKey(id, fs.sub.name);
		const at = lastRuns.get(key);
		if (at !== undefined && (newest === undefined || at > newest.at)) {
			newest = { at, status: lastStatuses.get(key) };
		}
	}
	return newest?.status;
}

export function buildCueFleetFlows(input: CueFlowsInput): CueFleetFlows {
	const { fleetSubs, agents, chains, lastRuns, lastStatuses, streaks } = input;
	const historyKnown = input.historyAvailable !== false;
	const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
	const ordered = [...fleetSubs].sort(
		(a, b) => a.pipelineName.localeCompare(b.pipelineName) || a.sub.name.localeCompare(b.sub.name)
	);
	const byKey = new Map(ordered.map((fs) => [fs.key, fs]));

	// Declared edges only: an observed edge with no declaration is a cue.yaml
	// that changed since, and will not run again.
	const agentNodes = new Map<string, { agentId: string; label: string }>();
	const downstream = new Map<string, string[]>();
	const upstream = new Map<string, string[]>();
	for (const chain of chains.chains) {
		for (const node of chain.nodes) {
			if (node.kind === 'agent' && node.agentId) {
				agentNodes.set(node.id, { agentId: node.agentId, label: node.label });
			}
		}
		for (const edge of chain.edges) {
			if (!edge.declared) continue;
			downstream.set(edge.from, [...(downstream.get(edge.from) ?? []), edge.to]);
			upstream.set(edge.to, [...(upstream.get(edge.to) ?? []), edge.from]);
		}
	}
	const rank = new Map(ordered.map((fs, i) => [fs.key, i]));
	const byOrder = (a: string, b: string) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0);
	for (const list of downstream.values()) list.sort(byOrder);

	const failuresOf = (fs: CueFleetSubscription) =>
		streaks.reduce(
			(most, s) =>
				s.subscriptionName === fs.sub.name &&
				(fs.runsOn.includes(s.sessionId) || s.sessionId === fs.ownerId)
					? Math.max(most, s.consecutiveFailures)
					: most,
			0
		);

	const placed = new Set<string>();
	/** Set once every triggered flow is walked: what some trigger reaches. */
	let reachable: ReadonlySet<string> | null = null;

	/**
	 * Walk one flow from its top-level steps. `trigger` names what starts the
	 * top steps (an agent node, or `orphan` for the sources an orphan's reason
	 * already lists), so a top step does not list it again as another source.
	 */
	const walk = (
		tops: string[],
		parentAgentIds: readonly string[] | null,
		trigger: string | 'orphan' | null = null
	) => {
		const inFlow = new Map<string, CueFlowStep>();
		const parentOf = new Map<string, string | null>();
		let counter = 0;

		/**
		 * `passStart` is when the newest pass reached the step above: a step
		 * whose newest run is older has not been reached by that pass. A step
		 * the pass has not reached hands the same boundary down, so its own
		 * older run never makes a step below it look current.
		 */
		const visit = (
			key: string,
			parentKey: string | null,
			parentAgents: readonly string[] | null,
			passStart: number | undefined,
			path: readonly string[]
		): CueFlowStep => {
			const fs = byKey.get(key)!;
			const number = ++counter;
			const { label, detail } = stepLabel(fs, number);
			const lastRunMs = lastRunOf(fs, lastRuns);
			const consecutiveFailures = failuresOf(fs);
			const runStatus = newestRunStatus(fs, lastRuns, lastStatuses);
			const status: CueFlowStepStatus =
				consecutiveFailures > 0
					? 'failed'
					: lastRunMs === undefined
						? historyKnown
							? 'never'
							: 'unknown'
						: passStart !== undefined && lastRunMs < passStart
							? 'not-reached'
							: runStatus === 'completed'
								? 'ok'
								: runStatus === 'running'
									? 'running'
									: runStatus === undefined
										? 'unknown'
										: 'stopped';
			const reached = lastRunMs !== undefined && status !== 'not-reached';
			const step: CueFlowStep = {
				key,
				number,
				subscriptionName: fs.sub.name,
				pipelineName: fs.pipelineName,
				label,
				...(detail ? { detail } : {}),
				agentIds: fs.runsOn,
				agentNames: fs.runsOn.map(agentName),
				enabled: fs.sub.enabled !== false,
				status,
				...(lastRunMs !== undefined ? { lastRunMs } : {}),
				consecutiveFailures,
				handsOff: parentAgents !== null && !sameAgents(parentAgents, fs.runsOn),
				loopsBackTo: [],
				alsoAfter: [],
				fanIn: resolveAgentIds(asList(fs.sub.source_session), agents).length > 1,
				children: [],
			};
			inFlow.set(key, step);
			parentOf.set(key, parentKey);
			placed.add(key);
			// Nothing after a switched-off step runs, so the walk stops there.
			if (!step.enabled) return step;
			const onPath = [...path, key];
			for (const child of downstream.get(key) ?? []) {
				if (!byKey.has(child)) continue;
				// An orphan row stops where a trigger already reaches: that step
				// is not orphaned, and its own row shows it.
				if (trigger === 'orphan' && reachable?.has(child)) continue;
				if (onPath.includes(child)) {
					step.loopsBackTo.push(inFlow.get(child)!.label);
				} else if (!inFlow.has(child)) {
					step.children.push(visit(child, key, fs.runsOn, reached ? lastRunMs : passStart, onPath));
				}
			}
			return step;
		};

		// A top an earlier top already reached (it listens to both) is drawn
		// once, under that top.
		const steps: CueFlowStep[] = [];
		for (const key of tops) {
			if (!inFlow.has(key)) steps.push(visit(key, null, parentAgentIds, undefined, []));
		}

		// Other sources of each step, now that every step has its number.
		for (const step of inFlow.values()) {
			const parentKey = parentOf.get(step.key) ?? null;
			if (parentKey === null && trigger === 'orphan') continue;
			for (const source of upstream.get(step.key) ?? []) {
				if (source === parentKey || source === step.key) continue;
				if (parentKey === null && source === trigger) continue;
				const sourceStep = inFlow.get(source);
				if (sourceStep && sourceStep.loopsBackTo.includes(step.label)) continue;
				const agentNode = agentNodes.get(source);
				const sourceSub = byKey.get(source);
				const name = sourceStep
					? sourceStep.label
					: agentNode
						? `${agentNode.label}'s turns`
						: sourceSub
							? refName(sourceSub)
							: undefined;
				if (name && !step.alsoAfter.includes(name)) step.alsoAfter.push(name);
			}
		}
		return { steps, all: Array.from(inFlow.values()) };
	};

	const flows: CueFlow[] = [];
	const finish = (
		base: Pick<CueFlow, 'id' | 'kind' | 'event' | 'trigger' | 'triggerDetail' | 'nextFireMs'>,
		walked: ReturnType<typeof walk>
	) => {
		const { steps, all } = walked;
		const firstFailed = all.find((s) => s.status === 'failed');
		const lastRunMs = steps.reduce<number | undefined>(
			(newest, s) =>
				s.lastRunMs !== undefined && (newest === undefined || s.lastRunMs > newest)
					? s.lastRunMs
					: newest,
			undefined
		);
		flows.push({
			...base,
			...(lastRunMs !== undefined ? { lastRunMs } : {}),
			steps,
			stepCount: all.length,
			...(firstFailed ? { failedAtStep: firstFailed.number } : {}),
			enabled: steps.some((s) => s.enabled),
			pipelineNames: Array.from(new Set(all.map((s) => s.pipelineName))).sort((a, b) =>
				a.localeCompare(b)
			),
			agentIds: Array.from(new Set(all.flatMap((s) => s.agentIds))),
			needsAttention: false,
			hasLoop: all.some((s) => s.loopsBackTo.length > 0),
		});
	};

	// 1. Every subscription with a trigger of its own.
	for (const fs of ordered) {
		if (fs.sub.event === 'agent.completed') continue;
		const { trigger, detail } = describeCueFlowTrigger(fs);
		const nextFireMs = fs.sub.enabled !== false ? input.nextFireAt?.(fs) : undefined;
		finish(
			{
				id: `root\u0000${fs.key}`,
				kind: GROUP_OF_EVENT[fs.sub.event],
				event: fs.sub.event,
				trigger,
				...(detail ? { triggerDetail: detail } : {}),
				...(nextFireMs !== undefined ? { nextFireMs } : {}),
			},
			walk([fs.key], null)
		);
	}

	// 2. Agents outside Cue whose own finished turns start a chain.
	for (const [nodeId, node] of agentNodes) {
		const tops = (downstream.get(nodeId) ?? []).filter((key) => byKey.has(key));
		if (tops.length === 0) continue;
		finish(
			{
				id: nodeId,
				kind: 'agent',
				trigger: `${node.label} finishes a turn`,
				triggerDetail: 'any turn, typed or automated',
			},
			walk(tops, [node.agentId], nodeId)
		);
	}

	reachable = new Set(placed);

	// 3. Whatever no trigger reaches. Entry points first (steps whose sources
	// are all placed, off or missing), then any loop nothing enters.
	const orphanReason = (fs: CueFleetSubscription): { trigger: string; detail: string } => {
		const sources = (upstream.get(fs.key) ?? [])
			.map((key) => byKey.get(key))
			.filter((s): s is CueFleetSubscription => !!s);
		if (sources.length === 0) {
			// The narrowest thing it names: the subscription when it names one.
			const subs = asList(fs.sub.source_sub);
			const named = subs.length > 0 ? subs : asList(fs.sub.source_session);
			return {
				trigger: 'Source is missing',
				detail: named.length
					? `waits on "${named.join('", "')}", which nothing here runs`
					: 'waits on no source at all',
			};
		}
		const names = `"${sources.map(refName).join('", "')}"`;
		if (sources.every((s) => s.sub.enabled === false)) {
			return { trigger: 'Source switched off', detail: `waits on ${names}, which is off` };
		}
		return { trigger: 'Source never starts', detail: `waits on ${names}, which nothing starts` };
	};
	for (;;) {
		const left = ordered.filter((fs) => !placed.has(fs.key));
		if (left.length === 0) break;
		const leftKeys = new Set(left.map((fs) => fs.key));
		const entry =
			left.find((fs) => !(upstream.get(fs.key) ?? []).some((key) => leftKeys.has(key))) ?? left[0];
		const { trigger, detail } = orphanReason(entry);
		finish(
			{ id: `orphan\u0000${entry.key}`, kind: 'orphan', trigger, triggerDetail: detail },
			walk([entry.key], null, 'orphan')
		);
	}

	const groupIndex = (kind: CueFlowGroupKind) => CUE_FLOW_GROUP_ORDER.indexOf(kind);
	flows.sort(
		(a, b) =>
			groupIndex(a.kind) - groupIndex(b.kind) ||
			Number(b.stepCount > 1) - Number(a.stepCount > 1) ||
			(a.nextFireMs ?? Infinity) - (b.nextFireMs ?? Infinity) ||
			a.trigger.localeCompare(b.trigger) ||
			a.id.localeCompare(b.id)
	);

	const chainPipelines = new Set(
		flows.filter((f) => f.stepCount > 1).flatMap((f) => f.pipelineNames)
	);
	return {
		flows,
		totalPipelines: new Set(fleetSubs.map((fs) => fs.pipelineName)).size,
		chainPipelines: chainPipelines.size,
	};
}

const FAILURE_KINDS: ReadonlySet<CueAttentionKind> = new Set(['failing', 'failed-last-run']);

/**
 * Mark each flow that has a step in a Needs Attention group that is not
 * muted: the "Needs attention" filter then shows exactly the rows that panel
 * lists. A subscription item matches by its key, a failure item by agent and
 * subscription name.
 */
export function applyCueAttentionToFlows(
	result: CueFleetFlows,
	attention: readonly CueAttentionGroup[]
): CueFleetFlows {
	const keys = new Set<string>();
	const runKeys = new Set<string>();
	for (const group of attention) {
		if (group.severity === 'muted') continue;
		for (const item of group.items) {
			// A failure item names the agent the run happened on; every other item
			// names one subscription by its fleet key. Matching those by name too
			// would flag a different subscription that shares the name.
			if (FAILURE_KINDS.has(group.kind) && item.subscriptionName) {
				runKeys.add(cueRunKey(item.sessionId, item.subscriptionName));
			} else {
				keys.add(item.key);
			}
		}
	}
	const flagged = (step: CueFlowStep): boolean =>
		keys.has(step.key) ||
		step.agentIds.some((id) => runKeys.has(cueRunKey(id, step.subscriptionName))) ||
		step.children.some(flagged);
	return {
		...result,
		flows: result.flows.map((flow) => ({ ...flow, needsAttention: flow.steps.some(flagged) })),
	};
}
