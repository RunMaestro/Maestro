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
 * A manual run is never held: a person asked for it.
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
 * - `cli.trigger` only fires because someone asked.
 * - `plugin.event` owes its sender a receipt for a run that was admitted, and a
 *   held event has none.
 */
const NEVER_HELD_EVENTS: ReadonlySet<string> = new Set<CueEventType>([
	'time.once',
	'cli.trigger',
	'plugin.event',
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

/** Whether the app setting covers this subscription, before any override. */
export function isCueBatterySaverWork(sub: BatteryPolicyFields): boolean {
	// A run that costs battery is an agent turn. A shell command or a notice is
	// usually a cheap check, and holding it would hide what it watches for.
	const agentWork = sub.action !== 'command' && sub.action !== 'notify';
	return (
		agentWork &&
		(sub.event === 'time.heartbeat' ||
			sub.event === 'time.scheduled' ||
			sub.event.startsWith('github.'))
	);
}

/** Whether a subscription waits for power while the computer is on battery. */
export function cueWaitsForPower(sub: BatteryPolicyFields, saveBattery: boolean): boolean {
	if (!cueEventCanHoldOnBattery(sub.event)) return false;
	if (sub.on_battery) return sub.on_battery === 'hold';
	return saveBattery && isCueBatterySaverWork(sub);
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
	switch (event.type) {
		case 'time.heartbeat':
		case 'time.scheduled':
		case 'app.startup':
		case 'presence.return':
		case 'presence.leave':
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

/** The held work of one subscription, as the dashboard and the CLI show it. */
export interface CueBatteryHeldSubscription {
	sessionId: string;
	sessionName: string;
	subscriptionName: string;
	/** When the first of the held fires arrived, epoch ms. */
	heldSince: number;
	/** How many fires were held. */
	fires: number;
	/** How many runs start on power. Fewer than `fires` when fires collapsed. */
	runs: number;
	reason: string;
}

/** Whether Cue holds work for power now, and what it holds. */
export interface CueBatteryStatus {
	/** The `cueSaveBattery` setting. */
	saveBattery: boolean;
	/** On battery long enough to count (a bumped cable does not). */
	onBattery: boolean;
	held: CueBatteryHeldSubscription[];
}

/** `3 fires held, 1 run on power`: the counts behind a held subscription. */
export function describeCueBatteryHeld(
	held: Pick<CueBatteryHeldSubscription, 'fires' | 'runs'>
): string {
	return `${formatCountNoun(held.fires, 'fire')} held, ${formatCountNoun(held.runs, 'run')} on power`;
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
