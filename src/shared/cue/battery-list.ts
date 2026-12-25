/**
 * What Cue does with every subscription while the computer runs on battery,
 * and why: the Battery tab of the Cue modal and `maestro-cli cue battery`.
 *
 * Every row answers for the Save battery setting turned ON, whatever it is now.
 * The list is there to be read before the setting is relied on.
 *
 * It also looks past the subscription itself. A shell command keeps running on
 * battery, but a command can start an agent, and that agent run is the heavy
 * part. Such a command is marked, from four things Cue knows without guessing:
 * the command is a Cue agent message, a subscription chained to it runs an
 * agent, a past run of it fired `cue trigger`, or its own text calls the CLI
 * to give an agent work. A script that does the last one out of sight is not
 * seen, which is why each row also shows its run time.
 */

import { CUE_EVENT_LABELS } from './cue-summary';
import {
	cueEventCanHoldOnBattery,
	cueWaitsForPower,
	isCueAgentWork,
	type CueBatteryStatus,
	type CueBatteryWaitingSubscription,
	type CueOnBattery,
} from './battery-hold';
import type { CueEventType, CueSubscription } from './contracts';
import { buildCueFleetChains } from './fleet-chains';
import { cueRunKey, type CueFleetAgent, type CueFleetSubscription } from './fleet-summary';
import { formatNameList } from '../formatters';
import { composeCueSubscriptionId } from './subscription-id';

/** How far back run time and observed triggers are read. */
export const CUE_BATTERY_LIST_DAYS = 7;

/** Another subscription this one starts, and what happens to it on battery. */
export interface CueBatteryStartedWork {
	name: string;
	/** `trigger`: with `cue trigger`. `chain`: when this one completes. */
	by: 'trigger' | 'chain';
	waits: boolean;
	/** It runs on another computer, so it costs this battery nothing. */
	elsewhere?: true;
}

export interface CueBatteryListRow {
	subscriptionId: string;
	name: string;
	/** The agent that owns the trigger. */
	sessionId: string;
	sessionName: string;
	pipelineName: string;
	eventType: CueEventType;
	action: NonNullable<CueSubscription['action']>;
	/** Its own `on_battery`, or null when it follows the setting. */
	onBattery: CueOnBattery | null;
	/** False on an event that always runs: `on_battery` is refused there. */
	canWait: boolean;
	/** What it does on battery with Save battery on. */
	waits: boolean;
	/** Why, in one line. */
	reason: string;
	/** The agent work it starts, as far as Cue knows. */
	starts: CueBatteryStartedWork[];
	/**
	 * Set on a command that keeps running AND starts agent work that keeps
	 * running on this computer: the battery still pays for it. Says what it starts.
	 */
	startsAgents?: string;
	/** Runs and their total time over {@link CUE_BATTERY_LIST_DAYS} days. */
	runs: number;
	runtimeMs: number;
	/** Its runs that are due and wait now. */
	waiting?: Pick<CueBatteryWaitingSubscription, 'waitingSince' | 'fires' | 'runs' | 'reason'>;
}

export interface CueBatteryList extends Omit<CueBatteryStatus, 'waiting'> {
	/** Grouped: by pipeline, then agent, the longest-running first in each. */
	rows: CueBatteryListRow[];
}

/** One recorded `cue trigger` from a Cue run: who fired it and what it started. */
export interface CueObservedTrigger {
	callerSessionId: string;
	callerSubscription: string;
	startedSessionId: string;
	startedSubscription: string;
}

export interface CueBatteryListInput {
	fleetSubs: readonly CueFleetSubscription[];
	agents: readonly CueFleetAgent[];
	status: CueBatteryStatus;
	/** Whether an agent runs on another computer. */
	isAgentElsewhere: (agentId: string) => boolean;
	/** Per agent and subscription, keyed by {@link cueRunKey}. */
	runs: ReadonlyMap<string, { runs: number; runtimeMs: number }>;
	triggers: readonly CueObservedTrigger[];
}

/** `maestro-cli dispatch`, `... send`, `... ask`: the verbs that give an agent work. */
const CLI_AGENT_WORK =
	/maestro-cli(?:\.js)?["']?\s+(?:dispatch|send|ask|playbook\s+run|goal-run)\b/;
const CLI_CUE_TRIGGER = /\bcue\s+trigger\b/;

function commandText(sub: CueSubscription): string {
	return sub.command?.mode === 'shell' ? sub.command.shell : '';
}

/** Why a subscription waits or keeps running on battery, with Save battery on. */
export function describeCueBatteryRule(
	sub: Pick<CueSubscription, 'event' | 'action' | 'on_battery'>,
	elsewhere = false
): string {
	const event = CUE_EVENT_LABELS[sub.event] ?? sub.event;
	if (!cueEventCanHoldOnBattery(sub.event)) return `${event} always runs`;
	if (sub.on_battery === 'hold') return 'Set to wait for power';
	if (sub.on_battery === 'run') return 'Set to run on battery';
	if (sub.action === 'command') return 'A command keeps running';
	if (sub.action === 'notify') return 'A notice keeps running';
	if (elsewhere) return 'Its agent runs on another computer';
	if (sub.event === 'cli.trigger') return 'Waits when a Cue run starts it, runs when you do';
	return cueWaitsForPower(sub, { saveBattery: true })
		? 'Agent work that starts by itself waits'
		: `Agent work from ${event} keeps running`;
}

/** Whether all the work of a subscription is done on another computer. */
function runsElsewhere(
	fs: CueFleetSubscription,
	{ isAgentElsewhere }: Pick<CueBatteryListInput, 'isAgentElsewhere'>
): boolean {
	return fs.runsOn.length > 0 && fs.runsOn.every(isAgentElsewhere);
}

function startedWork(
	row: CueFleetSubscription,
	input: CueBatteryListInput,
	chained: readonly CueFleetSubscription[]
): CueBatteryStartedWork[] {
	const enabled = input.fleetSubs.filter((fs) => fs.sub.enabled !== false);
	const callers = new Set([row.ownerId, ...row.runsOn]);
	const text = commandText(row.sub);
	const named = CLI_CUE_TRIGGER.test(text) ? text.slice(text.search(CLI_CUE_TRIGGER)) : '';
	const triggered = enabled.filter(
		(fs) =>
			fs.key !== row.key &&
			(input.triggers.some(
				(t) =>
					callers.has(t.callerSessionId) &&
					t.callerSubscription === row.sub.name &&
					t.startedSubscription === fs.sub.name &&
					(fs.ownerId === t.startedSessionId || fs.runsOn.includes(t.startedSessionId))
			) ||
				(named !== '' && (named.includes(fs.sub.name) || named.includes(fs.pipelineName))))
	);
	const work: CueBatteryStartedWork[] = [];
	const add = (fs: CueFleetSubscription, by: CueBatteryStartedWork['by']) => {
		if (!isCueAgentWork(fs.sub) || work.some((w) => w.name === fs.sub.name)) return;
		const elsewhere = runsElsewhere(fs, input);
		work.push({
			name: fs.sub.name,
			by,
			waits: cueWaitsForPower(fs.sub, {
				saveBattery: true,
				elsewhere,
				startedByCue: by === 'trigger',
			}),
			...(elsewhere ? { elsewhere } : {}),
		});
	};
	for (const fs of triggered) add(fs, 'trigger');
	for (const fs of chained) add(fs, 'chain');
	return work;
}

/** What a command that keeps running puts on the battery, or undefined for nothing known. */
function describeStartedAgents(
	sub: CueSubscription,
	starts: readonly CueBatteryStartedWork[],
	{ agents, isAgentElsewhere }: Pick<CueBatteryListInput, 'agents' | 'isAgentElsewhere'>
): string | undefined {
	if (sub.command?.mode === 'cli') {
		const { target } = sub.command.cli;
		const agent = agents.find(({ id, name }) => id === target || name === target);
		return agent && isAgentElsewhere(agent.id) ? undefined : 'Sends a message to an agent';
	}
	const running = starts.filter((work) => !work.waits && !work.elsewhere).map((work) => work.name);
	if (running.length > 0) return `Starts ${formatNameList(running)}`;
	return CLI_AGENT_WORK.test(commandText(sub)) ? 'Its command gives an agent work' : undefined;
}

export function buildCueBatteryList(input: CueBatteryListInput): CueBatteryList {
	const { fleetSubs, agents, status } = input;
	// A subscription somebody switched off neither waits nor runs.
	const enabled = fleetSubs.filter((fs) => fs.sub.enabled !== false);
	const byKey = new Map(enabled.map((fs) => [fs.key, fs]));
	const chainedTo = new Map<string, CueFleetSubscription[]>();
	for (const { edges } of buildCueFleetChains(enabled, agents).chains) {
		for (const { from, to } of edges) {
			const next = byKey.get(to);
			if (next && from !== to) chainedTo.set(from, [...(chainedTo.get(from) ?? []), next]);
		}
	}
	const waitingByKey = new Map(
		status.waiting.map((w) => [cueRunKey(w.sessionId, w.subscriptionName), w])
	);

	const rows = enabled.map((fs): CueBatteryListRow => {
		const { sub } = fs;
		const elsewhere = runsElsewhere(fs, input);
		const waits = cueWaitsForPower(sub, { saveBattery: true, elsewhere });
		const action = sub.action ?? 'prompt';
		const starts = action === 'command' ? startedWork(fs, input, chainedTo.get(fs.key) ?? []) : [];
		const startsAgents =
			action === 'command' && !waits ? describeStartedAgents(sub, starts, input) : undefined;
		const waiting = waitingByKey.get(cueRunKey(fs.ownerId, sub.name));
		let runs = 0;
		let runtimeMs = 0;
		for (const sessionId of fs.runsOn) {
			const seen = input.runs.get(cueRunKey(sessionId, sub.name));
			runs += seen?.runs ?? 0;
			runtimeMs += seen?.runtimeMs ?? 0;
		}
		return {
			subscriptionId: composeCueSubscriptionId(fs.ownerId, sub),
			name: sub.name,
			sessionId: fs.ownerId,
			sessionName: fs.ownerName,
			pipelineName: fs.pipelineName,
			eventType: sub.event,
			action,
			onBattery: sub.on_battery ?? null,
			canWait: cueEventCanHoldOnBattery(sub.event),
			waits,
			reason: describeCueBatteryRule(sub, elsewhere),
			starts,
			...(startsAgents ? { startsAgents } : {}),
			runs,
			runtimeMs,
			...(waiting
				? {
						waiting: {
							waitingSince: waiting.waitingSince,
							fires: waiting.fires,
							runs: waiting.runs,
							reason: waiting.reason,
						},
					}
				: {}),
		};
	});

	rows.sort(
		(a, b) =>
			a.pipelineName.localeCompare(b.pipelineName) ||
			a.sessionName.localeCompare(b.sessionName) ||
			a.sessionId.localeCompare(b.sessionId) ||
			b.runtimeMs - a.runtimeMs ||
			a.name.localeCompare(b.name)
	);
	return {
		saveBattery: status.saveBattery,
		onBattery: status.onBattery,
		subscriptions: status.subscriptions,
		rows,
	};
}

/** The parts of the list a reader can narrow it to. */
export const CUE_BATTERY_VIEWS = ['waits', 'runs', 'starts-agents', 'all'] as const;

export type CueBatteryView = (typeof CUE_BATTERY_VIEWS)[number];

export function filterCueBatteryRows(
	rows: readonly CueBatteryListRow[],
	view: CueBatteryView
): CueBatteryListRow[] {
	switch (view) {
		case 'waits':
			return rows.filter((row) => row.waits);
		case 'runs':
			return rows.filter((row) => !row.waits);
		case 'starts-agents':
			return rows.filter((row) => row.startsAgents !== undefined);
		case 'all':
			return [...rows];
	}
}

export interface CueBatteryAgentGroup {
	sessionId: string;
	sessionName: string;
	rows: CueBatteryListRow[];
}

export interface CueBatteryPipelineGroup {
	pipelineName: string;
	agents: CueBatteryAgentGroup[];
}

/** Rows as pipeline, then agent. Keeps the order {@link buildCueBatteryList} gave them. */
export function groupCueBatteryRows(rows: readonly CueBatteryListRow[]): CueBatteryPipelineGroup[] {
	const pipelines = new Map<string, Map<string, CueBatteryAgentGroup>>();
	for (const row of rows) {
		const agents = pipelines.get(row.pipelineName) ?? new Map<string, CueBatteryAgentGroup>();
		pipelines.set(row.pipelineName, agents);
		const group = agents.get(row.sessionId) ?? {
			sessionId: row.sessionId,
			sessionName: row.sessionName,
			rows: [],
		};
		agents.set(row.sessionId, group);
		group.rows.push(row);
	}
	return [...pipelines].map(([pipelineName, agents]) => ({
		pipelineName,
		agents: [...agents.values()],
	}));
}

/** What the list means right now, above it: `Plugged in. ...`. */
export function describeCueBatteryList(
	list: Pick<CueBatteryList, 'saveBattery' | 'onBattery' | 'subscriptions' | 'rows'>
): string {
	if (!list.saveBattery) {
		const own = list.rows.some((row) => row.onBattery === 'hold')
			? ' Until then, only subscriptions set to wait do so.'
			: '';
		return `Save battery is off. This is what waits on battery once you turn it on.${own}`;
	}
	if (!list.onBattery) return 'Plugged in, so nothing waits. This is what waits on battery.';
	const due = list.rows.filter((row) => row.waiting).length;
	return `On battery: ${list.subscriptions} waiting, ${due} with a run due.`;
}
