/**
 * Which Cue work waits while the computer runs on battery.
 *
 * The rules, and nothing that acts on them: the engine's hold service
 * (`src/main/cue/cue-battery-hold.ts`) decides WHEN the computer counts as on
 * battery, keeps what it held, and starts it again. Runtime-agnostic, so the
 * validator, the renderer, the bridge and the CLI read the same rules.
 *
 * Two inputs decide:
 *
 * - The app setting `cueSaveBattery` (this computer's settings, never
 *   cue.yaml). On, it holds the agent work that starts by itself on a clock or
 *   a GitHub poll: `time.heartbeat`, `time.scheduled` and `github.*`.
 * - The subscription key `on_battery`, which overrides the setting both ways.
 *   `run` is for work with a deadline, `hold` for a heavy shell command or any
 *   other work the setting leaves alone. Absent means "follow the setting".
 *
 * The setting covers work that drains THIS computer. An agent on an SSH remote or
 * on a Maestro host runs elsewhere, so its work keeps going, as model work on
 * another machine does (`local-models/battery-hold.ts`). `hold` still applies.
 *
 * A run a person asked for never waits. A run that ANOTHER Cue run asked for does:
 * a heartbeat command that calls `maestro-cli cue trigger` is Cue starting its own
 * work, so what it triggers follows the same two rules (see `trigger-origin.ts`).
 *
 * The state is called "waiting" on every surface. "Paused" already means a
 * subscription somebody switched off.
 */

import { formatCountNoun } from '../formatters';
import type { CueEvent, CueEventType, CueSubscription } from './contracts';

/** The `cueSaveBattery` default: Cue runs on battery exactly as it did before. */
export const DEFAULT_CUE_SAVE_BATTERY = false;

/** The values of a subscription's `on_battery`. */
export const CUE_ON_BATTERY = ['run', 'hold'] as const;

export type CueOnBattery = (typeof CUE_ON_BATTERY)[number];

/** What the hold is, in the words every surface shows. */
export const CUE_BATTERY_HOLD_REASON = 'Waiting for power: this computer is on battery.';

/** The same row once power is back and its turn in the staggered start has not come. */
export const CUE_BATTERY_RELEASE_REASON = 'Power is back: starting soon.';

/**
 * Events that can never be held, whatever the subscription says.
 *
 * - `time.once` deletes itself after its one fire and has its own lateness rule
 *   (`grace_minutes`).
 * - `plugin.event` owes its sender a receipt for a run that was admitted, and a
 *   held event has none.
 * - `power.battery` says that the computer is on battery now. Held until power is
 *   back, it could only ever run when that is no longer true.
 *
 * `power.ac` is not here. By the time it fires the hold has ended, so nothing
 * holds it, and a Cue run that triggers its subscription by name on battery is
 * starting work like any other.
 */
const NEVER_HELD_EVENTS: ReadonlySet<string> = new Set<CueEventType>([
	'time.once',
	'plugin.event',
	'power.battery',
]);

/** Whether `on_battery` means anything on this event. */
export function cueEventCanHoldOnBattery(eventType: string | undefined): boolean {
	return eventType !== undefined && !NEVER_HELD_EVENTS.has(eventType);
}

/** Narrow a value from cue.yaml, the CLI, the bridge or a form. */
export function parseCueOnBattery(value: unknown): CueOnBattery | null {
	return typeof value === 'string' && (CUE_ON_BATTERY as readonly string[]).includes(value)
		? (value as CueOnBattery)
		: null;
}

type BatteryPolicyFields = Pick<CueSubscription, 'event' | 'action' | 'on_battery'>;

/**
 * Whether a subscription starts an agent. That is what costs battery: a shell
 * command or a notice is usually a cheap check, and holding it would hide what
 * it watches for.
 */
export function isCueAgentWork(sub: Pick<CueSubscription, 'action'>): boolean {
	return sub.action !== 'command' && sub.action !== 'notify';
}

/**
 * Whether the app setting covers this subscription, before any override.
 * `cli.trigger` is covered because a Cue run can fire it. When a person does,
 * the dispatcher never asks.
 */
function isCueBatterySaverWork(sub: BatteryPolicyFields): boolean {
	return (
		isCueAgentWork(sub) &&
		(sub.event === 'time.heartbeat' ||
			sub.event === 'time.scheduled' ||
			sub.event === 'cli.trigger' ||
			sub.event.startsWith('github.'))
	);
}

/** What decides whether a subscription waits, besides the subscription. */
export interface CueBatteryConditions {
	/** The `cueSaveBattery` setting. */
	saveBattery: boolean;
	/** Every agent that does its work runs on another computer. */
	elsewhere?: boolean;
	/** For one run: a Cue run fired it by name, so its own event does not matter. */
	startedByCue?: boolean;
}

/** Whether a subscription waits for power while the computer is on battery. */
export function cueWaitsForPower(
	sub: BatteryPolicyFields,
	{ saveBattery, elsewhere = false, startedByCue = false }: CueBatteryConditions
): boolean {
	if (!cueEventCanHoldOnBattery(sub.event)) return false;
	if (sub.on_battery) return sub.on_battery === 'hold';
	if (!saveBattery || elsewhere) return false;
	return startedByCue ? isCueAgentWork(sub) : isCueBatterySaverWork(sub);
}

/** Whether another Cue run fired this event (`cue trigger` from a Cue command). */
export function isStartedByCue(event: Pick<CueEvent, 'payload'>): boolean {
	return event.payload.manual === true && Boolean(event.payload.startedByCue);
}

/**
 * Which held events of one subscription are the same work, so only the newest
 * is kept. An empty key means every fire is.
 *
 * A clock fire carries nothing of its own, so eight missed heartbeats are one
 * run. An event ABOUT something is not interchangeable: the GitHub poller
 * records an item as seen the moment it emits it and never emits it again, so
 * collapsing two pull requests into one run would lose the first.
 */
export function cueBatteryHoldItemKey(event: Pick<CueEvent, 'id' | 'type' | 'payload'>): string {
	const { payload } = event;
	// A trigger by name carries only what its caller gave it. Two with the same
	// prompt are one run, and two prompts are two pieces of work.
	if (payload.manual === true) {
		const given = [payload.sourceAgentId, payload.cliPrompt];
		return given.some((part) => part !== undefined)
			? ['trigger', ...given.map((part) => part ?? '')].join('\u0000')
			: '';
	}
	switch (event.type) {
		case 'time.heartbeat':
		case 'time.scheduled':
		case 'app.startup':
		case 'presence.return':
		case 'presence.leave':
		case 'power.ac':
			return '';
		case 'github.pull_request':
		case 'github.issue':
		case 'github.label':
			return payload.number === undefined
				? event.id
				: [payload.repo, payload.type, payload.number, payload.label]
						.filter((part) => part !== undefined)
						.join('\u0000');
		case 'file.changed':
		case 'task.pending':
			return typeof payload.path === 'string' ? payload.path : event.id;
		default:
			return event.id;
	}
}

/** The runs of one subscription that wait, as the app and the CLI show them. */
export interface CueBatteryWaitingSubscription {
	sessionId: string;
	sessionName: string;
	subscriptionName: string;
	/** When the first of the waiting fires arrived, epoch ms. */
	waitingSince: number;
	/** How many fires came in. */
	fires: number;
	/** How many runs start on power. Fewer than `fires` when fires collapsed. */
	runs: number;
	reason: string;
}

/** Whether Cue makes work wait for power now, and what waits. */
export interface CueBatteryStatus {
	/** The `cueSaveBattery` setting. */
	saveBattery: boolean;
	/** On battery long enough to count (a bumped cable does not). */
	onBattery: boolean;
	/**
	 * How many subscriptions wait now, whether or not a run of theirs is due yet.
	 * 0 on power.
	 */
	subscriptions: number;
	/** The subscriptions that have a run due. */
	waiting: CueBatteryWaitingSubscription[];
}

/** `1 run waiting (8 fires)`: the counts behind a waiting subscription. */
export function describeCueBatteryWaiting(
	waiting: Pick<CueBatteryWaitingSubscription, 'fires' | 'runs'>
): string {
	const runs = `${formatCountNoun(waiting.runs, 'run')} waiting`;
	return waiting.fires > waiting.runs
		? `${runs} (${formatCountNoun(waiting.fires, 'fire')})`
		: runs;
}

/** What an `on_battery` write reports. `updated` names every subscription it changed. */
export type CueOnBatteryWriteResult =
	| { ok: true; updated: string[] }
	| { ok: false; error: string };

/**
 * Set or remove `on_battery` on one raw cue.yaml subscription record, in
 * place. `null` removes the key: absent is the only spelling of "follow the
 * setting".
 */
export function writeCueOnBatteryField(
	record: Record<string, unknown>,
	value: CueOnBattery | null
): void {
	if (value === null) delete record.on_battery;
	else record.on_battery = value;
}
