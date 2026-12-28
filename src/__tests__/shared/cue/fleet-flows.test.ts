import { describe, expect, it } from 'vitest';
import type { CueRunStatus, CueSubscription } from '../../../shared/cue/contracts';
import type { CueFailureStreak } from '../../../shared/cue/failure-streak';
import type { CueAttentionGroup } from '../../../shared/cue/fleet-attention';
import { buildCueFleetChains } from '../../../shared/cue/fleet-chains';
import {
	applyCueAttentionToFlows,
	buildCueFleetFlows,
	describeCueFlowTrigger,
	describeNextFire,
	type CueFlow,
	type CueFlowStep,
	type CueFlowsInput,
} from '../../../shared/cue/fleet-flows';
import {
	cueFleetSubscriptionKey,
	cueRunKey,
	type CueFleetAgent,
	type CueFleetSubscription,
} from '../../../shared/cue/fleet-summary';

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const HOUR = 3_600_000;

const AGENTS: CueFleetAgent[] = [
	{ id: 'a', name: 'Alpha' },
	{ id: 'b', name: 'Bravo' },
	{ id: 'c', name: 'Charlie' },
	{ id: 'd', name: 'Delta' },
];

function sub(name: string, extra: Partial<CueSubscription> = {}): CueSubscription {
	return {
		name,
		event: 'time.heartbeat',
		enabled: true,
		prompt: 'p',
		interval_minutes: 30,
		...extra,
	} as CueSubscription;
}

function fs(
	name: string,
	pipeline: string,
	ownerId: string,
	extra: Partial<CueSubscription> = {},
	runsOn: string[] = [ownerId]
): CueFleetSubscription {
	const s = sub(name, { pipeline_name: pipeline, ...extra });
	return {
		key: cueFleetSubscriptionKey(ownerId, s),
		pipelineName: pipeline,
		ownerId,
		ownerName: AGENTS.find((a) => a.id === ownerId)?.name ?? ownerId,
		runsOn,
		sub: s,
	};
}

function listener(
	name: string,
	pipeline: string,
	ownerId: string,
	sourceSession: string | string[],
	sourceSub?: string | string[],
	extra: Partial<CueSubscription> = {}
): CueFleetSubscription {
	return fs(name, pipeline, ownerId, {
		event: 'agent.completed',
		interval_minutes: undefined,
		source_session: sourceSession,
		...(sourceSub !== undefined ? { source_sub: sourceSub } : {}),
		...extra,
	});
}

function build(
	fleetSubs: CueFleetSubscription[],
	overrides: Partial<Omit<CueFlowsInput, 'fleetSubs' | 'chains'>> = {}
) {
	const lastRuns = overrides.lastRuns ?? new Map<string, number>();
	return buildCueFleetFlows({
		nowMs: NOW,
		fleetSubs,
		agents: AGENTS,
		chains: buildCueFleetChains(fleetSubs, AGENTS),
		lastRuns,
		// Every recorded run completed, unless a test says otherwise.
		lastStatuses: new Map(Array.from(lastRuns.keys(), (key) => [key, 'completed' as const])),
		streaks: [],
		...overrides,
	});
}

/** `label` of every step, depth first, indented two spaces per level. */
function outline(flow: CueFlow): string[] {
	const lines: string[] = [];
	const visit = (step: CueFlowStep, depth: number) => {
		lines.push(`${'  '.repeat(depth)}${step.label}`);
		step.children.forEach((c) => visit(c, depth + 1));
	};
	flow.steps.forEach((s) => visit(s, 0));
	return lines;
}

function allSteps(flow: CueFlow): CueFlowStep[] {
	const out: CueFlowStep[] = [];
	const visit = (step: CueFlowStep) => {
		out.push(step);
		step.children.forEach(visit);
	};
	flow.steps.forEach(visit);
	return out;
}

const flowOf = (flows: CueFlow[], trigger: string) => flows.find((f) => f.trigger === trigger)!;

function streak(sessionId: string, subscriptionName: string, n: number): CueFailureStreak {
	return {
		sessionId,
		sessionName: sessionId,
		subscriptionName,
		consecutiveFailures: n,
		firstFailedAt: new Date(NOW - 3 * HOUR).toISOString(),
		lastFailedAt: new Date(NOW - HOUR).toISOString(),
		lastStatus: 'failed',
		alertThreshold: 3,
		failing: n >= 3,
	} as CueFailureStreak;
}

describe('buildCueFleetFlows', () => {
	it('makes one row per root, grouped by trigger kind in the fixed order', () => {
		const result = build([
			fs('watch', 'Notes', 'a', { event: 'file.changed', watch: 'notes/**' }),
			fs('pulse', 'Pulse', 'b', { event: 'time.heartbeat', interval_minutes: 5 }),
			fs('digest', 'Digest', 'a', {
				event: 'time.scheduled',
				schedule_times: ['06:30'],
				interval_minutes: undefined,
			}),
			fs('boot', 'Boot', 'c', { event: 'app.startup' }),
			fs('poke', 'Poke', 'c', { event: 'cli.trigger' }),
		]);
		expect(result.flows.map((f) => [f.kind, f.trigger])).toEqual([
			['schedule', 'Daily 06:30'],
			['heartbeat', 'Every 5m'],
			['file', 'notes/**'],
			['startup', 'At app start'],
			['cli', 'From CLI'],
		]);
		expect(result.totalPipelines).toBe(5);
		expect(result.chainPipelines).toBe(0);
	});

	it('nests each agent.completed follower under the step it waits on, depth first', () => {
		const result = build([
			fs('Daily', 'Daily', 'a', { event: 'app.startup' }),
			listener('Daily-chain-1', 'Daily', 'b', 'Alpha', 'Daily'),
			listener('Daily-chain-2', 'Daily', 'b', 'Bravo', 'Daily-chain-1'),
		]);
		const flow = result.flows[0];
		expect(outline(flow)).toEqual(['Daily', '  step 2', '    step 3']);
		expect(flow.stepCount).toBe(3);
		expect(result.flows).toHaveLength(1);
		expect(result.chainPipelines).toBe(1);
	});

	it('labels generated names "step N" with the first prompt line, and keeps a real name or label', () => {
		const result = build([
			fs('Daily', 'Daily', 'a', { event: 'app.startup', prompt: '\n  pull the markets\nmore' }),
			listener('Daily-chain-7', 'Daily', 'a', 'Alpha', 'Daily', { prompt: 'write the summary' }),
			listener('publish', 'Daily', 'a', 'Alpha', 'Daily-chain-7', { prompt: 'publish it' }),
			listener('Daily-fanin', 'Daily', 'a', 'Alpha', 'publish', { label: 'Wrap up' }),
		]);
		const steps = allSteps(result.flows[0]);
		expect(steps.map((s) => [s.label, s.detail])).toEqual([
			['Daily', 'pull the markets'],
			['step 2', 'write the summary'],
			['publish', undefined],
			['Wrap up', undefined],
		]);
	});

	it('draws a fan-out as siblings at the same indent', () => {
		const result = build([
			fs('root', 'Fan', 'a', { event: 'cli.trigger' }),
			listener('left', 'Fan', 'b', 'Alpha', 'root'),
			listener('right', 'Fan', 'c', 'Alpha', 'root'),
		]);
		expect(outline(result.flows[0])).toEqual(['root', '  left', '  right']);
		expect(allSteps(result.flows[0]).map((s) => s.handsOff)).toEqual([false, true, true]);
	});

	it('shows a fan-in step once, under its first source, and names the other one', () => {
		const result = build([
			fs('root', 'Merge', 'a', { event: 'cli.trigger' }),
			listener('left', 'Merge', 'b', 'Alpha', 'root'),
			listener('right', 'Merge', 'c', 'Alpha', 'root'),
			listener('join', 'Merge', 'd', ['Bravo', 'Charlie'], ['left', 'right']),
		]);
		const flow = result.flows[0];
		expect(outline(flow)).toEqual(['root', '  left', '    join', '  right']);
		const join = allSteps(flow).find((s) => s.label === 'join')!;
		expect(join.alsoAfter).toEqual(['right']);
		expect(join.fanIn).toBe(true);
	});

	it('marks a loop on the step that returns, without following it', () => {
		const result = build([
			fs('start', 'Loop', 'a', { event: 'cli.trigger' }),
			listener('ping', 'Loop', 'a', 'Alpha', ['start', 'pong']),
			listener('pong', 'Loop', 'a', 'Alpha', 'ping'),
		]);
		const flow = result.flows[0];
		expect(outline(flow)).toEqual(['start', '  ping', '    pong']);
		const steps = allSteps(flow);
		expect(steps.find((s) => s.label === 'pong')!.loopsBackTo).toEqual(['ping']);
		// The edge back is a loop, not a second source to list.
		expect(steps.find((s) => s.label === 'ping')!.alsoAfter).toEqual([]);
		expect(flow.hasLoop).toBe(true);
	});

	it('marks a self-loop on the step itself', () => {
		const result = build([
			fs('kick', 'Self', 'a', { event: 'cli.trigger' }),
			// No source_sub: every run on Alpha starts it, its own included.
			listener('echo', 'Self', 'a', 'Alpha'),
		]);
		const echo = allSteps(result.flows[0]).find((s) => s.label === 'echo')!;
		expect(echo.loopsBackTo).toEqual(['echo']);
	});

	it('shows a switched-off step dimmed and stops there; its followers land in No trigger reaches it', () => {
		const result = build([
			fs('root', 'Chain', 'a', { event: 'cli.trigger' }),
			listener('Chain-chain-2', 'Chain', 'a', 'Alpha', 'root', { enabled: false }),
			listener('Chain-chain-3', 'Chain', 'a', 'Alpha', 'Chain-chain-2', { prompt: 'finish up' }),
		]);
		const main = result.flows[0];
		expect(outline(main)).toEqual(['root', '  step 2']);
		expect(allSteps(main)[1].enabled).toBe(false);

		const orphan = result.flows.find((f) => f.kind === 'orphan')!;
		expect(orphan.trigger).toBe('Source switched off');
		expect(orphan.triggerDetail).toBe('waits on "Chain-chain-2", which is off');
		expect(outline(orphan)).toEqual(['step 1']);
		expect(allSteps(orphan)[0].detail).toBe('finish up');
		// The reason already names the source; the step does not repeat it.
		expect(allSteps(orphan)[0].alsoAfter).toEqual([]);
		expect(result.flows[result.flows.length - 1]).toBe(orphan);
	});

	it('does not expand a switched-off root, and dims the whole row', () => {
		const result = build([
			fs('root', 'Off', 'a', { event: 'cli.trigger', enabled: false }),
			listener('next', 'Off', 'a', 'Alpha', 'root'),
		]);
		const root = result.flows.find((f) => f.kind === 'cli')!;
		expect(root.enabled).toBe(false);
		expect(root.stepCount).toBe(1);
		expect(result.flows.find((f) => f.kind === 'orphan')!.trigger).toBe('Source switched off');
	});

	it('puts a step whose source names no subscription that exists in No trigger reaches it', () => {
		const result = build([listener('lost', 'Lost', 'a', 'Alpha', 'gone')]);
		expect(result.flows).toHaveLength(1);
		expect(result.flows[0]).toMatchObject({
			kind: 'orphan',
			trigger: 'Source is missing',
			triggerDetail: 'waits on "gone", which nothing here runs',
		});
	});

	it('gives a loop that nothing enters a home', () => {
		const result = build([
			listener('x', 'Island', 'a', 'Alpha', 'y'),
			listener('y', 'Island', 'a', 'Alpha', 'x'),
		]);
		expect(result.flows).toHaveLength(1);
		expect(result.flows[0].kind).toBe('orphan');
		expect(result.flows[0].trigger).toBe('Source never starts');
		expect(result.flows[0].stepCount).toBe(2);
	});

	it("starts a chain from an agent outside Cue's own turns", () => {
		const result = build([listener('react', 'React', 'a', 'Delta')]);
		expect(result.flows[0]).toMatchObject({ kind: 'agent', trigger: 'Delta finishes a turn' });
		expect(result.flows[0].steps[0].handsOff).toBe(true);
		expect(result.flows[0].steps[0].alsoAfter).toEqual([]);
	});

	it('reads status from last runs and open failure streaks, and says where the run stopped', () => {
		const flows = [
			fs('root', 'Status', 'a', { event: 'cli.trigger' }),
			listener('two', 'Status', 'a', 'Alpha', 'root'),
			listener('three', 'Status', 'b', 'Alpha', 'two'),
			listener('four', 'Status', 'b', 'Bravo', 'three'),
		];
		const lastRuns = new Map([
			[cueRunKey('a', 'root'), NOW - 2 * HOUR],
			[cueRunKey('a', 'two'), NOW - 2 * HOUR + 60_000],
			[cueRunKey('b', 'three'), NOW - 2 * HOUR + 120_000],
			// Ran last week: the newest pass never got here.
			[cueRunKey('b', 'four'), NOW - 7 * 24 * HOUR],
		]);
		const result = build(flows, { lastRuns, streaks: [streak('b', 'three', 2)] });
		const flow = result.flows[0];
		expect(allSteps(flow).map((s) => s.status)).toEqual(['ok', 'ok', 'failed', 'not-reached']);
		expect(allSteps(flow)[2].consecutiveFailures).toBe(2);
		expect(flow.failedAtStep).toBe(3);
		expect(flow.lastRunMs).toBe(NOW - 2 * HOUR);
		// Needs Attention decides that, after it reads these rows.
		expect(flow.needsAttention).toBe(false);

		const quiet = build(flows);
		expect(allSteps(quiet.flows[0]).map((s) => s.status)).toEqual([
			'never',
			'never',
			'never',
			'never',
		]);
	});

	it('flags a flow that has a step in a Needs Attention group, but not a muted one', () => {
		const flows = [
			fs('late', 'Late', 'a', { event: 'cli.trigger' }),
			listener('after', 'Late', 'b', 'Alpha', 'late'),
		];
		const group = (severity: CueAttentionGroup['severity']): CueAttentionGroup[] => [
			{
				kind: severity === 'muted' ? 'awaiting-event' : 'failed-last-run',
				label: 'x',
				severity,
				items: [
					// A failure item names the agent the step ran on, not its key.
					{ key: 'k', sessionId: 'b', sessionName: 'Bravo', subscriptionName: 'after', detail: '' },
				],
			},
		];
		const built = build(flows);
		expect(applyCueAttentionToFlows(built, group('warning')).flows[0].needsAttention).toBe(true);
		expect(applyCueAttentionToFlows(built, group('muted')).flows[0].needsAttention).toBe(false);
		// A subscription item matches by its key.
		const byKey: CueAttentionGroup[] = [
			{
				kind: 'unreachable',
				label: 'x',
				severity: 'warning',
				items: [{ key: flows[1].key, sessionId: 'b', sessionName: 'Bravo', detail: '' }],
			},
		];
		expect(applyCueAttentionToFlows(built, byKey).flows[0].needsAttention).toBe(true);
	});

	it('carries the next fire for time triggers that are on', () => {
		const flows = [
			fs('pulse', 'Pulse', 'a', { event: 'time.heartbeat', interval_minutes: 5 }),
			fs('off', 'Off', 'a', { event: 'time.heartbeat', interval_minutes: 5, enabled: false }),
		];
		const result = build(flows, { nextFireAt: () => NOW + 60_000 });
		expect(flowOf(result.flows, 'Every 5m').nextFireMs).toBe(NOW + 60_000);
		expect(result.flows.find((f) => !f.enabled)!.nextFireMs).toBeUndefined();
	});

	it('never drops a pipeline: every pipeline is in some row', () => {
		const fleetSubs = [
			fs('a1', 'One', 'a', { event: 'cli.trigger' }),
			listener('a2', 'Two', 'b', 'Alpha', 'a1'),
			listener('a3', 'Three', 'b', 'Bravo', 'a2', { enabled: false }),
			listener('a4', 'Four', 'c', 'Bravo', 'a3'),
			listener('a5', 'Five', 'c', 'Nobody', 'nothing'),
			listener('a6', 'Six', 'd', 'Delta'),
			fs('a7', 'Seven', 'd', { event: 'time.once', fire_at: '2026-12-25T09:00:00Z' }),
		];
		const result = build(fleetSubs);
		const covered = new Set(result.flows.flatMap((f) => f.pipelineNames));
		expect(covered.size).toBe(result.totalPipelines);
		expect(result.totalPipelines).toBe(7);
		const placed = new Set(result.flows.flatMap((f) => allSteps(f).map((s) => s.key)));
		expect(placed.size).toBe(fleetSubs.length);
	});
});

describe('review fixes', () => {
	it('reports a run that has not completed as running or stopped, never ok', () => {
		const flows = [fs('root', 'Runs', 'a', { event: 'cli.trigger' })];
		const lastRuns = new Map([[cueRunKey('a', 'root'), NOW - HOUR]]);
		const statusWith = (status: CueRunStatus | undefined) =>
			allSteps(
				build(flows, {
					lastRuns,
					lastStatuses: new Map(status ? [[cueRunKey('a', 'root'), status]] : []),
				}).flows[0]
			)[0].status;
		expect(statusWith('completed')).toBe('ok');
		expect(statusWith('running')).toBe('running');
		expect(statusWith('stopped')).toBe('stopped');
		// Ended badly with no open streak (cut short when the app quit).
		expect(statusWith('failed')).toBe('stopped');
		expect(statusWith(undefined)).toBe('unknown');
	});

	it('says unknown, not never, when run history could not be read', () => {
		const flows = [fs('root', 'Runs', 'a', { event: 'cli.trigger' })];
		expect(allSteps(build(flows, { historyAvailable: false }).flows[0])[0].status).toBe('unknown');
		expect(allSteps(build(flows).flows[0])[0].status).toBe('never');
	});

	it('keeps the newest pass boundary through a step it has not reached', () => {
		const flows = [
			fs('root', 'Pass', 'a', { event: 'cli.trigger' }),
			listener('middle', 'Pass', 'a', 'Alpha', 'root'),
			listener('tail', 'Pass', 'a', 'Alpha', 'middle'),
		];
		// The old pass ran root, middle, tail at 0, 10, 20; the new one has
		// started the root at 100 and reached neither step below it.
		const lastRuns = new Map([
			[cueRunKey('a', 'root'), NOW + 100],
			[cueRunKey('a', 'middle'), NOW + 10],
			[cueRunKey('a', 'tail'), NOW + 20],
		]);
		expect(allSteps(build(flows, { lastRuns }).flows[0]).map((s) => s.status)).toEqual([
			'ok',
			'not-reached',
			'not-reached',
		]);
	});

	it('draws a top-level step once when an earlier top already reaches it', () => {
		// Delta (outside Cue) starts left on Alpha; merge on Bravo listens to
		// Delta and to any Alpha run, so left also reaches it.
		const left = listener('left', 'Join', 'a', 'Delta');
		const merge = listener('merge', 'Join', 'b', ['Delta', 'Alpha']);
		const result = build([left, merge]);
		const flow = result.flows.find((f) => f.kind === 'agent')!;
		expect(outline(flow)).toEqual(['left', '  merge']);
		expect(flow.stepCount).toBe(2);
		expect(allSteps(flow)).toHaveLength(flow.stepCount);
	});

	it('stops an orphan row at a step a trigger already reaches', () => {
		const a = fs('a', 'Mixed', 'a', { event: 'cli.trigger', enabled: false });
		const d = fs('d', 'Mixed', 'a', { event: 'cli.trigger' });
		const b = listener('b', 'Mixed', 'a', 'Alpha', 'a');
		// Runs after any Alpha completion: d reaches it, so does b.
		const c = listener('c', 'Mixed', 'b', 'Alpha');
		const result = build([a, d, b, c]);
		const orphan = result.flows.find((f) => f.kind === 'orphan')!;
		expect(outline(orphan)).toEqual(['b']);
		const fromD = result.flows.find((f) => f.id.endsWith(d.key))!;
		expect(outline(fromD)).toEqual(['d', '  c']);
	});

	it('matches a non-failure attention item by its key, not by a shared name', () => {
		// Alpha owns an orphan `sync`; Bravo owns a healthy `sync` that fans out to Alpha.
		const orphanSync = listener('sync', 'Orphan Sync', 'a', 'Alpha', 'gone');
		const healthy = fs('sync', 'Healthy Sync', 'b', { event: 'cli.trigger' }, ['a']);
		const built = build([orphanSync, healthy]);
		const unreachable: CueAttentionGroup[] = [
			{
				kind: 'unreachable',
				label: 'x',
				severity: 'warning',
				items: [
					{
						key: orphanSync.key,
						sessionId: 'a',
						sessionName: 'Alpha',
						subscriptionName: 'sync',
						detail: '',
					},
				],
			},
		];
		const flagged = applyCueAttentionToFlows(built, unreachable).flows;
		expect(flagged.find((f) => f.kind === 'orphan')!.needsAttention).toBe(true);
		expect(flagged.find((f) => f.kind === 'cli')!.needsAttention).toBe(false);
	});
});

describe('describeNextFire', () => {
	it('counts hours inside a day and names the day past it', () => {
		expect(describeNextFire(NOW + 5 * HOUR + 22 * 60_000, NOW)).toBe('next in 5h 22m');
		const far = NOW + 5 * 24 * HOUR;
		expect(describeNextFire(far, NOW)).toBe(
			`next ${new Date(far).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}`
		);
	});
});

describe('describeCueFlowTrigger', () => {
	it('says when a trigger fires in plain words', () => {
		const words = (extra: Partial<CueSubscription>) =>
			describeCueFlowTrigger(fs('x', 'P', 'a', { interval_minutes: undefined, ...extra }));
		expect(
			words({
				event: 'time.scheduled',
				schedule_times: ['09:00'],
				schedule_days: ['mon', 'tue', 'wed', 'thu', 'fri'],
			})
		).toEqual({ trigger: 'Weekdays 09:00' });
		expect(words({ event: 'time.heartbeat', interval_minutes: 90 })).toEqual({
			trigger: 'Every 1h 30m',
		});
		expect(words({ event: 'github.pull_request', repo: 'acme/widgets' })).toEqual({
			trigger: 'New pull request',
			detail: 'acme/widgets',
		});
		expect(words({ event: 'github.label', gh_labels: ['bug'] }).trigger).toBe('Label added: bug');
		expect(words({ event: 'task.pending', watch: 'todo.md' })).toEqual({
			trigger: 'todo.md',
			detail: 'unchecked task',
		});
		expect(words({ event: 'system.wake', min_sleep_minutes: 60 })).toEqual({
			trigger: 'Computer wakes',
			detail: 'after 60m asleep',
		});
		expect(words({ event: 'agent.idle' })).toEqual({ trigger: 'Agent goes idle' });
		expect(words({ event: 'presence.return', away_minutes: 30 })).toEqual({
			trigger: 'You come back',
			detail: 'after 30m away',
		});
	});
});
