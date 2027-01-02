/** The list of what waits on battery: the reasons, the marked commands, the groups. */

import { describe, expect, it } from 'vitest';
import {
	buildCueBatteryList,
	describeCueBatteryList,
	describeCueBatteryRule,
	filterCueBatteryRows,
	groupCueBatteryRows,
	type CueBatteryListInput,
} from '../../../shared/cue/battery-list';
import type { CueSubscription } from '../../../shared/cue/contracts';
import { cueRunKey, type CueFleetSubscription } from '../../../shared/cue/fleet-summary';

const agents = [
	{ id: 'alpha', name: 'Alpha' },
	{ id: 'bravo', name: 'Bravo' },
];

function fleetSub(
	overrides: Partial<CueSubscription> & Pick<CueSubscription, 'name' | 'event'>,
	ownerId = 'alpha'
): CueFleetSubscription {
	const sub = { enabled: true, prompt: 'x', ...overrides } as CueSubscription;
	return {
		key: `${ownerId}/${sub.name}`,
		pipelineName: sub.pipeline_name ?? sub.name,
		ownerId,
		ownerName: agents.find((a) => a.id === ownerId)!.name,
		runsOn: [ownerId],
		sub,
	};
}

const shell = (command: string): Pick<CueSubscription, 'action' | 'command'> => ({
	action: 'command',
	command: { mode: 'shell', shell: command },
});

function build(fleetSubs: CueFleetSubscription[], overrides: Partial<CueBatteryListInput> = {}) {
	return buildCueBatteryList({
		fleetSubs,
		agents,
		status: { saveBattery: true, onBattery: false, subscriptions: 0, waiting: [] },
		isAgentElsewhere: () => false,
		runs: new Map(),
		triggers: [],
		...overrides,
	});
}
const rowOf = (list: ReturnType<typeof build>, name: string) =>
	list.rows.find((row) => row.name === name)!;

describe('buildCueBatteryList', () => {
	it('answers for the setting turned on, whatever it is now, and leaves out switched-off work', () => {
		const list = build(
			[
				fleetSub({ name: 'Nightly review', event: 'time.scheduled' }),
				fleetSub({ name: 'Off', event: 'time.scheduled', enabled: false }),
			],
			{ status: { saveBattery: false, onBattery: false, subscriptions: 0, waiting: [] } }
		);
		expect(list.rows).toMatchObject([{ name: 'Nightly review', waits: true, onBattery: null }]);
	});

	it('marks a command whose past run triggered agent work that keeps running', () => {
		const subs = (target: Partial<CueSubscription>) => [
			fleetSub({ name: 'Collect', event: 'time.scheduled', ...shell('./collect.sh') }),
			fleetSub({ name: 'Write report', event: 'cli.trigger', ...target }, 'bravo'),
		];
		const triggers = [
			{
				callerSessionId: 'alpha',
				callerSubscription: 'Collect',
				startedSessionId: 'bravo',
				startedSubscription: 'Write report',
			},
		];
		// By default the triggered run waits, so the command is not a hole.
		const covered = rowOf(build(subs({}), { triggers }), 'Collect');
		expect(covered.starts).toEqual([{ name: 'Write report', by: 'trigger', waits: true }]);
		expect(covered.startsAgents).toBeUndefined();

		const open = rowOf(build(subs({ on_battery: 'run' }), { triggers }), 'Collect');
		expect(open).toMatchObject({ waits: false, startsAgents: 'Starts Write report' });
	});

	it('marks a command that a chain, its own text or an agent message gives agent work', () => {
		const list = build([
			fleetSub({ name: 'Check', event: 'time.heartbeat', ...shell('./check.sh') }),
			fleetSub({
				name: 'Act on it',
				event: 'agent.completed',
				source_session: 'Alpha',
				source_sub: 'Check',
			}),
			fleetSub({ name: 'Ping', event: 'time.heartbeat', ...shell('maestro-cli ask Bravo hi') }),
			fleetSub({
				name: 'Tell',
				event: 'time.heartbeat',
				action: 'command',
				command: { mode: 'cli', cli: { command: 'send', target: 'bravo' } },
			}),
			fleetSub({ name: 'Disk space', event: 'time.heartbeat', ...shell('df -h') }),
		]);
		expect(rowOf(list, 'Check').startsAgents).toBe('Starts Act on it');
		expect(rowOf(list, 'Ping').startsAgents).toBeTruthy();
		expect(rowOf(list, 'Tell').startsAgents).toBeTruthy();
		expect(rowOf(list, 'Disk space').startsAgents).toBeUndefined();
	});

	it('keeps work on another computer running, and does not mark a command that starts it', () => {
		const shared = fleetSub({ name: 'Shared', event: 'time.scheduled' }, 'bravo');
		shared.runsOn = ['alpha', 'bravo'];
		const list = build(
			[
				fleetSub({ name: 'Remote review', event: 'time.scheduled' }, 'bravo'),
				fleetSub({ name: 'Remote index', event: 'time.scheduled', on_battery: 'hold' }, 'bravo'),
				shared,
				fleetSub({
					name: 'Tell',
					event: 'time.heartbeat',
					action: 'command',
					command: { mode: 'cli', cli: { command: 'send', target: 'Bravo' } },
				}),
				fleetSub({
					name: 'Start',
					event: 'time.heartbeat',
					...shell('maestro-cli cue trigger "Remote review"'),
				}),
			],
			{ isAgentElsewhere: (id) => id === 'bravo' }
		);
		expect(rowOf(list, 'Remote review')).toMatchObject({
			waits: false,
			reason: 'Its agent runs on another computer',
		});
		expect(rowOf(list, 'Remote index').waits).toBe(true);
		// One of its two agents works here.
		expect(rowOf(list, 'Shared').waits).toBe(true);
		expect(rowOf(list, 'Start').starts).toEqual([
			{ name: 'Remote review', by: 'trigger', waits: false, elsewhere: true },
		]);
		expect(filterCueBatteryRows(list.rows, 'starts-agents')).toEqual([]);
	});

	it('does not mark a command that waits itself', () => {
		const list = build([
			fleetSub({
				name: 'Ping',
				event: 'time.heartbeat',
				...shell('maestro-cli ask Bravo hi'),
				on_battery: 'hold',
			}),
		]);
		expect(rowOf(list, 'Ping')).toMatchObject({ waits: true, onBattery: 'hold' });
		expect(filterCueBatteryRows(list.rows, 'starts-agents')).toEqual([]);
	});

	it('adds up runs on every fan-out agent, and carries what waits now', () => {
		const review = fleetSub({ name: 'Review', event: 'time.scheduled' });
		review.runsOn = ['alpha', 'bravo'];
		const list = build([review], {
			runs: new Map([
				[cueRunKey('alpha', 'Review'), { runs: 2, runtimeMs: 1_000 }],
				[cueRunKey('bravo', 'Review'), { runs: 2, runtimeMs: 3_000 }],
			]),
			status: {
				saveBattery: true,
				onBattery: true,
				subscriptions: 1,
				waiting: [
					{
						sessionId: 'alpha',
						sessionName: 'Alpha',
						subscriptionName: 'Review',
						waitingSince: 5,
						fires: 3,
						runs: 1,
						reason: 'On battery.',
					},
				],
			},
		});
		expect(list.rows[0]).toMatchObject({
			runs: 4,
			runtimeMs: 4_000,
			waiting: { waitingSince: 5, fires: 3, runs: 1 },
		});
		expect(describeCueBatteryList(list)).toBe('On battery: 1 waiting, 1 with a run due.');
	});

	it('groups by pipeline then agent, the longest-running first', () => {
		const list = build(
			[
				fleetSub({ name: 'Short', event: 'time.scheduled', pipeline_name: 'Reports' }),
				fleetSub({ name: 'Long', event: 'time.scheduled', pipeline_name: 'Reports' }),
				fleetSub({ name: 'Other', event: 'time.scheduled', pipeline_name: 'Reports' }, 'bravo'),
				fleetSub({ name: 'Inbox', event: 'time.scheduled', pipeline_name: 'Inbox' }),
			],
			{ runs: new Map([[cueRunKey('alpha', 'Long'), { runs: 1, runtimeMs: 9_000 }]]) }
		);
		expect(
			groupCueBatteryRows(list.rows).map((p) => [
				p.pipelineName,
				p.agents.map((a) => [a.sessionName, a.rows.map((r) => r.name)]),
			])
		).toEqual([
			['Inbox', [['Alpha', ['Inbox']]]],
			[
				'Reports',
				[
					['Alpha', ['Long', 'Short']],
					['Bravo', ['Other']],
				],
			],
		]);
	});
});

describe('describeCueBatteryRule', () => {
	it('names the event, the action or the own choice that decides', () => {
		expect(describeCueBatteryRule({ event: 'time.once' })).toMatch(/always runs/);
		expect(describeCueBatteryRule({ event: 'time.heartbeat', action: 'command' })).toMatch(
			/command/i
		);
		expect(describeCueBatteryRule({ event: 'webhook.received' })).toMatch(/Webhook/);
		expect(describeCueBatteryRule({ event: 'cli.trigger' })).toMatch(/Cue run/);
		expect(describeCueBatteryRule({ event: 'time.heartbeat', on_battery: 'run' })).toMatch(
			/^Set to run/
		);
	});
});
