/**
 * Cue fleet summary fixtures shared by the Dashboard tab tests.
 *
 * Built on local hours, the way the main process builds them, so the bar
 * testids (`cue-fleet-bar-past-9`) name the same hour in every time zone.
 * Pipelines "Nightly Digest", "Inbox Sweep" and "Weekly Notes" on agents
 * "Alpha" and "Bravo".
 */

import {
	HOUR_MS,
	startOfLocalHour,
	type CueFleetHour,
	type CueFleetSummary,
	type CueFleetUpcomingHour,
} from '../../../../../shared/cue/fleet-summary';
import type { CueFleetChain } from '../../../../../shared/cue/fleet-chains';
import type { CueAttentionGroup } from '../../../../../shared/cue/fleet-attention';
import type { CueFleetFlows, CueFlow, CueFlowStep } from '../../../../../shared/cue/fleet-flows';

/** 14:20 local: the current hour is 14, the first past bar is 15:00 yesterday. */
export const FLEET_NOW_MS = new Date(2026, 11, 21, 14, 20, 0, 0).getTime();
export const CURRENT_HOUR_START_MS = startOfLocalHour(FLEET_NOW_MS);

/** Start of the past bar for `hour` (local hour of day) inside the 24-hour window. */
export function pastHourStart(hour: number): number {
	const back = (14 - hour + 24) % 24;
	return CURRENT_HOUR_START_MS - back * HOUR_MS;
}

/** Start of upcoming slot `index` (0 is the current hour, 1 the next full hour). */
export function upcomingHourStart(index: number): number {
	return CURRENT_HOUR_START_MS + index * HOUR_MS;
}

const zeroRuns = () => ({ runs: 0, runtimeMs: 0, failed: 0 });
const zeroFires = () => ({ fires: 0, estRuntimeMs: 0 });

function emptyHours(): CueFleetHour[] {
	return Array.from({ length: 24 }, (_, i) => {
		const startMs = CURRENT_HOUR_START_MS - (23 - i) * HOUR_MS;
		return {
			startMs,
			endMs: startMs + HOUR_MS,
			hour: new Date(startMs).getHours(),
			work: zeroRuns(),
			heartbeat: zeroRuns(),
		};
	});
}

function emptyUpcoming(): CueFleetUpcomingHour[] {
	return Array.from({ length: 9 }, (_, i) => {
		const startMs = upcomingHourStart(i);
		return {
			startMs,
			endMs: startMs + HOUR_MS,
			hour: new Date(startMs).getHours(),
			work: zeroFires(),
			heartbeat: zeroFires(),
		};
	});
}

function totalsOf(hours: CueFleetHour[]): CueFleetSummary['totals'] {
	const totals = { work: zeroRuns(), heartbeat: zeroRuns() };
	for (const h of hours) {
		for (const kind of ['work', 'heartbeat'] as const) {
			totals[kind].runs += h[kind].runs;
			totals[kind].runtimeMs += h[kind].runtimeMs;
			totals[kind].failed += h[kind].failed;
		}
	}
	return totals;
}

/** A fleet with nothing configured: zero everything, no chains, nothing to attend to. */
export function makeEmptyFleet(overrides: Partial<CueFleetSummary> = {}): CueFleetSummary {
	const hours = emptyHours();
	return {
		generatedAtMs: FLEET_NOW_MS,
		engineEnabled: true,
		historyAvailable: true,
		retentionDays: 14,
		pipelineCount: 0,
		agentCount: 0,
		queued: 0,
		running: 0,
		hours,
		totals: totalsOf(hours),
		upcoming: emptyUpcoming(),
		upcomingFires: [],
		chains: { chains: [], chainingPipelines: 0, totalPipelines: 0 },
		flows: { flows: [], totalPipelines: 0, chainPipelines: 0 },
		attention: [],
		...overrides,
	};
}

/** "Nightly Digest" (Alpha) starts "Inbox Sweep" (Alpha and Bravo). */
export function makeChain(overrides: Partial<CueFleetChain> = {}): CueFleetChain {
	return {
		id: 'chain-digest',
		pipelineNames: ['Nightly Digest', 'Inbox Sweep'],
		nodes: [
			{
				id: 'Nightly Digest\u0000nightly-digest',
				kind: 'subscription',
				label: 'nightly-digest',
				subscriptionName: 'nightly-digest',
				pipelineName: 'Nightly Digest',
				agentNames: ['Alpha'],
				enabled: true,
				rank: 0,
				inCycle: false,
			},
			{
				id: 'Inbox Sweep\u0000inbox-sweep',
				kind: 'subscription',
				label: 'inbox-sweep',
				subscriptionName: 'inbox-sweep',
				pipelineName: 'Inbox Sweep',
				agentNames: ['Alpha', 'Bravo'],
				enabled: true,
				rank: 1,
				inCycle: false,
			},
		],
		edges: [
			{
				from: 'Nightly Digest\u0000nightly-digest',
				to: 'Inbox Sweep\u0000inbox-sweep',
				declared: true,
				observedRuns: 3,
				inCycle: false,
			},
		],
		hasCycle: false,
		...overrides,
	};
}

const AGENT_NAMES: Record<string, string> = { alpha: 'Alpha', bravo: 'Bravo' };

/** One step of a flow, on Alpha unless told otherwise. */
export function makeStep(overrides: Partial<CueFlowStep> = {}): CueFlowStep {
	const agentIds = overrides.agentIds ?? ['alpha'];
	return {
		key: `Nightly Digest\u0000${overrides.subscriptionName ?? 'nightly-digest'}`,
		number: 1,
		subscriptionName: 'nightly-digest',
		pipelineName: 'Nightly Digest',
		label: 'nightly-digest',
		agentIds,
		agentNames: agentIds.map((id) => AGENT_NAMES[id] ?? id),
		enabled: true,
		status: 'ok',
		lastRunMs: FLEET_NOW_MS - 2 * HOUR_MS,
		consecutiveFailures: 0,
		handsOff: false,
		loopsBackTo: [],
		alsoAfter: [],
		fanIn: false,
		children: [],
		...overrides,
	};
}

function countSteps(steps: readonly CueFlowStep[]): number {
	return steps.reduce((n, s) => n + 1 + countSteps(s.children), 0);
}

function pipelinesOf(steps: readonly CueFlowStep[]): string[] {
	return Array.from(
		new Set(steps.flatMap((s) => [s.pipelineName, ...pipelinesOf(s.children)]))
	).sort();
}

function agentsOf(steps: readonly CueFlowStep[]): string[] {
	return Array.from(new Set(steps.flatMap((s) => [...s.agentIds, ...agentsOf(s.children)])));
}

/** A flow whose counts, pipelines and agents are derived from its steps. */
export function makeFlow(
	overrides: Partial<CueFlow> & Pick<CueFlow, 'id' | 'kind' | 'trigger' | 'steps'>
): CueFlow {
	const { steps } = overrides;
	return {
		stepCount: countSteps(steps),
		enabled: true,
		pipelineNames: pipelinesOf(steps),
		agentIds: agentsOf(steps),
		needsAttention: false,
		hasLoop: false,
		lastRunMs: steps[0]?.lastRunMs,
		...overrides,
	};
}

/**
 * Three pipelines, one chain: a daily Nightly Digest on Alpha that failed
 * three runs and so never reached the Inbox Sweep it hands to (Alpha and
 * Bravo); a 15-minute Inbox Sweep heartbeat on Bravo; and a Weekly Notes file
 * watcher on Alpha that has never fired.
 */
export function makeFlows(): CueFleetFlows {
	return {
		totalPipelines: 3,
		chainPipelines: 2,
		flows: [
			makeFlow({
				id: 'root-digest',
				kind: 'schedule',
				event: 'time.scheduled',
				trigger: 'Daily 02:00',
				nextFireMs: FLEET_NOW_MS + 11 * HOUR_MS + 40 * 60_000,
				stoppedAtStep: 1,
				needsAttention: true,
				steps: [
					makeStep({
						status: 'failed',
						consecutiveFailures: 3,
						children: [
							makeStep({
								key: 'Inbox Sweep\u0000Inbox Sweep-chain-1',
								number: 2,
								subscriptionName: 'Inbox Sweep-chain-1',
								pipelineName: 'Inbox Sweep',
								label: 'step 2',
								detail: 'sort the overnight mail',
								agentIds: ['alpha', 'bravo'],
								status: 'not-reached',
								lastRunMs: FLEET_NOW_MS - 30 * HOUR_MS,
								handsOff: true,
							}),
						],
					}),
				],
			}),
			makeFlow({
				id: 'root-pulse',
				kind: 'heartbeat',
				event: 'time.heartbeat',
				trigger: 'Every 15m',
				nextFireMs: FLEET_NOW_MS + 5 * 60_000,
				steps: [
					makeStep({
						key: 'Inbox Sweep\u0000inbox-pulse',
						subscriptionName: 'inbox-pulse',
						pipelineName: 'Inbox Sweep',
						label: 'inbox-pulse',
						agentIds: ['bravo'],
						lastRunMs: FLEET_NOW_MS - 10 * 60_000,
					}),
				],
			}),
			makeFlow({
				id: 'root-notes',
				kind: 'file',
				event: 'file.changed',
				trigger: 'notes/**/*.md',
				triggerDetail: 'file changes',
				steps: [
					makeStep({
						key: 'Weekly Notes\u0000Weekly Notes',
						subscriptionName: 'Weekly Notes',
						pipelineName: 'Weekly Notes',
						label: 'Weekly Notes',
						detail: 'summarize what changed',
						status: 'never',
						lastRunMs: undefined,
					}),
				],
			}),
		],
	};
}

export function makeAttention(): CueAttentionGroup[] {
	return [
		{
			kind: 'failing',
			label: 'failing',
			severity: 'error',
			items: [
				{
					key: 'alpha\u0000nightly-digest',
					sessionId: 'alpha',
					sessionName: 'Alpha',
					subscriptionName: 'nightly-digest',
					pipelineName: 'Nightly Digest',
					detail: '3 failed runs in a row',
					lastRunMs: FLEET_NOW_MS - 2 * HOUR_MS,
				},
			],
		},
		{
			kind: 'not-owner',
			label: 'shared cue.yaml, not the owner',
			severity: 'warning',
			items: [
				{
					key: 'bravo',
					sessionId: 'bravo',
					sessionName: 'Bravo',
					detail: 'Alpha owns this cue.yaml',
				},
			],
		},
	];
}

/**
 * A realistic fleet: 2 agents, 3 pipelines (2 of them chain), runs at 09:00
 * (one failed) and 13:00, heartbeats at 09:00 and 11:00, and the next fires at
 * 16:00 (one Nightly Digest run plus four heartbeats).
 */
export function makeFleet(overrides: Partial<CueFleetSummary> = {}): CueFleetSummary {
	const hours = emptyHours();
	const at = (hour: number) => hours.find((h) => h.startMs === pastHourStart(hour))!;
	at(9).work = { runs: 4, runtimeMs: 240_000, failed: 1 };
	at(9).heartbeat = { runs: 12, runtimeMs: 6_000, failed: 0 };
	at(11).heartbeat = { runs: 6, runtimeMs: 3_000, failed: 0 };
	at(13).work = { runs: 2, runtimeMs: 60_000, failed: 0 };

	const upcoming = emptyUpcoming();
	// Slot 2 is 16:00, two hours past the current one.
	upcoming[2].work = { fires: 1, estRuntimeMs: 60_000 };
	upcoming[2].heartbeat = { fires: 4, estRuntimeMs: 2_000 };

	return makeEmptyFleet({
		pipelineCount: 3,
		agentCount: 2,
		hours,
		totals: totalsOf(hours),
		upcoming,
		upcomingFires: [
			{
				hourStartMs: upcomingHourStart(2),
				firstAtMs: upcomingHourStart(2) + 30 * 60_000,
				fires: 1,
				estRuntimeMs: 60_000,
				heartbeat: false,
				subscriptionName: 'nightly-digest',
				pipelineName: 'Nightly Digest',
				sessionId: 'alpha',
				sessionName: 'Alpha',
			},
			{
				hourStartMs: upcomingHourStart(2),
				firstAtMs: upcomingHourStart(2) + 5 * 60_000,
				fires: 4,
				estRuntimeMs: 2_000,
				heartbeat: true,
				subscriptionName: 'inbox-pulse',
				pipelineName: 'Inbox Sweep',
				sessionId: 'bravo',
				sessionName: 'Bravo',
			},
		],
		chains: { chains: [makeChain()], chainingPipelines: 2, totalPipelines: 3 },
		flows: makeFlows(),
		attention: makeAttention(),
		...overrides,
	});
}
